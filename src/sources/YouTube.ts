import {
  Array as Arr,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  HashMap,
  HashSet,
  Layer,
  Context,
  Option,
  Predicate,
  Queue,
  Redacted,
  Ref,
  Result,
  Scope,
  Semaphore,
  Stream,
  String as Str,
  SubscriptionRef,
} from "effect";
import { HttpClient } from "effect/http";
import type { MediaItem, MediaKind } from "@timmo001/effect-upnext-shared";
import {
  authorizeUrl,
  exchangeCode,
  type FeedEntry,
  type GoogleTokens,
  make as makeYouTubeClient,
  manageScope,
  type PlaylistEntry,
  playlistUrl,
  refreshTokens,
  requiredScope,
  type Subscription,
  toMediaItem,
  toSavedItem,
  type VideoDetails,
  YouTubeAuthError,
  type YouTubeError,
} from "@timmo001/effect-youtube";
import {
  type ChannelCandidate,
  type ChannelNotify,
  type FeedItem,
  SourceError,
  type SourceStatus,
} from "@timmo001/effect-upnext";
import { type ConfigError, UpnextConfig } from "../config/Config.js";
import { pollDelay } from "../config/quietHours.js";
import { Desktop } from "../desktop/Desktop.js";
import { FeedStore } from "../feed/Feed.js";
import { autoOpenEnabled, UpnextState } from "../state/State.js";
import { itemsToOpen } from "./autoOpen.js";
import { candidateOrder } from "./candidates.js";
import { listenForCode, youtubeSignIn } from "./signIn.js";
import { wakeups } from "./wakeups.js";

// Uploads older than this drop out of the feed.
const uploadWindow = Duration.days(7);

// A scheduled stream this far past its start that still isn't live has been
// abandoned. YouTube keeps listing those as upcoming.
const upcomingGrace = Duration.hours(2);

const feedConcurrency = 4;

const signInTimeout = Duration.minutes(5);

// Refresh the access token this long before it expires.
const refreshMargin = Duration.minutes(1);

const noApiKey = "Set youtube.api_key to see live and upcoming streams";

const noChannels = "Add YouTube channels to channels.yml";

const noGoogleClient =
  "Set youtube.client_id and youtube.client_secret to sign in";

const signInMessage = "Run upnext auth youtube to see your subscriptions";

const noPlaylistSignIn =
  "Set youtube.client_id and youtube.client_secret, then sign in, to use your watch-later playlist";

const noPlaylistAccess =
  "The Google sign-in doesn't allow changing your watch-later playlist";

const signInAgain = "Run upnext auth youtube to sign in again";

const feedsDownMessage =
  "YouTube's channel feeds aren't working, so only channels in channels.yml are being checked";

// A sign-in from before the playlist was set may only allow reading. Google
// not saying counts as allowed, and the API has the final word.
const canChangePlaylists = (tokens: Option.Option<GoogleTokens>) =>
  Option.match(
    Option.flatMap(tokens, ({ scopes }) => scopes),
    {
      onNone: () => true,
      onSome: (scopes) => Arr.contains(scopes, manageScope),
    },
  );

const youtubeError = (message: string) =>
  new SourceError({ source: "youtube", message });

// Accepts a channel ID or a /channel/<ID> URL.
const channelIdFrom = (value: string) => {
  const trimmed = Str.trim(value);

  return Option.getOrElse(
    Option.flatMap(
      Option.fromNullishOr(/\/channel\/([\w-]+)/.exec(trimmed)),
      (match) => Option.fromNullishOr(match[1]),
    ),
    () => trimmed,
  );
};

export interface YouTubeSourceService {
  // Checks now. With `open`, opens every live stream set to auto-open.
  readonly recheck: (open: boolean) => Effect.Effect<void, SourceError>;
  // Starts signing in to Google and returns the page to open.
  readonly signIn: Effect.Effect<string, SourceError>;
  // Subscriptions that aren't in channels.yml.
  readonly candidates: Effect.Effect<
    ReadonlyArray<ChannelCandidate>,
    SourceError
  >;
  readonly addChannel: (
    id: string,
    open: Option.Option<boolean>,
    notify: ChannelNotify,
  ) => Effect.Effect<void, SourceError>;
  readonly removeChannel: (id: string) => Effect.Effect<void, SourceError>;
  // The watch-later playlist as saved items, then after each change. Empty
  // until it's been read, and when there's no playlist set.
  readonly watchLater: Stream.Stream<ReadonlyArray<MediaItem>>;
  // Adds a video to the watch-later playlist, or returns None when there's
  // no playlist set.
  readonly saveToWatchLater: (
    videoId: string,
  ) => Effect.Effect<Option.Option<MediaItem>, SourceError>;
  // Removes any of these item IDs that are in the watch-later playlist.
  readonly removeFromWatchLater: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, SourceError>;
}

export class YouTubeSource extends Context.Service<
  YouTubeSource,
  YouTubeSourceService
>()("YouTubeSource") {
  static readonly layer = Layer.effect(
    YouTubeSource,
    Effect.gen(function* () {
      const config = yield* UpnextConfig;
      const state = yield* UpnextState;
      const feed = yield* FeedStore;
      const desktop = yield* Desktop;
      const http = yield* HttpClient.HttpClient;
      const provideHttp = Effect.provideService(HttpClient.HttpClient, http);

      const checking = yield* Semaphore.make(1);
      const trigger = yield* Queue.sliding<void>(1);
      // False until the first check, which counts as startup.
      const started = yield* Ref.make(false);
      const signInHandle = yield* FiberHandle.make<void, never>();

      // The access token from the last refresh, kept until it nearly expires.
      const session = yield* Ref.make(Option.none<GoogleTokens>());

      // The watch-later playlist as last read or changed. Reads and changes
      // take turns, so a check doesn't undo a change made while it ran.
      const playlist = yield* SubscriptionRef.make<
        ReadonlyArray<PlaylistEntry>
      >([]);

      const playlistLock = yield* Semaphore.make(1);

      // Channels read at least once. A channel's first read isn't announced,
      // so adding one doesn't announce a week of uploads.
      const knownChannels = yield* Ref.make(HashSet.empty<string>());

      const announce = ({ item }: FeedItem) =>
        desktop.notify({
          title:
            item.kind === "live"
              ? `${item.channel?.name ?? "A channel"} is live`
              : `New from ${item.channel?.name ?? "YouTube"}`,
          body: item.title,
          url: item.url,
          sound: true,
        });

      const storedRefreshToken = Effect.map(state.get, ({ youtube }) =>
        Option.map(
          Option.filter(
            Option.fromUndefinedOr(youtube?.refreshToken),
            Str.isNonEmpty,
          ),
          Redacted.make,
        ),
      );

      // None when not signed in to Google.
      const accessToken = Effect.gen(function* () {
        const { youtube } = yield* config.settings;
        const refreshToken = yield* storedRefreshToken;

        if (Option.isNone(youtube.google) || Option.isNone(refreshToken)) {
          return Option.none<Redacted.Redacted>();
        }

        const now = yield* DateTime.now;

        const cached = Option.filter(yield* Ref.get(session), ({ expiresAt }) =>
          DateTime.isGreaterThan(
            expiresAt,
            DateTime.addDuration(now, refreshMargin),
          ),
        );

        if (Option.isSome(cached)) {
          return Option.some(cached.value.accessToken);
        }

        const tokens = yield* refreshTokens(
          youtube.google.value,
          refreshToken.value,
        ).pipe(provideHttp);

        yield* Ref.set(session, Option.some(tokens));

        return Option.some(tokens.accessToken);
      });

      const check = Effect.fn("YouTubeSource.check")(
        function* (open: boolean) {
          const settings = yield* config.settings;
          const channels = (yield* config.channels).youtube;
          const now = yield* DateTime.now;

          const failureStatus = (error: {
            readonly _tag: string;
            readonly message: string;
          }): SourceStatus =>
            Predicate.isTagged(error, "YouTubeAuthError")
              ? {
                  source: "youtube",
                  state: "auth-required",
                  message: `${error.message}. Run upnext auth youtube to sign in again`,
                  checkedAt: now,
                }
              : {
                  source: "youtube",
                  state: "error",
                  message: error.message,
                  checkedAt: now,
                };

          const token = yield* Effect.result(accessToken);

          const signedIn = Result.getOrElse(token, () =>
            Option.none<Redacted.Redacted>(),
          );

          const client = yield* makeYouTubeClient({
            apiKey: settings.youtube.apiKey,
            accessToken: signedIn,
          }).pipe(provideHttp);

          const subscribed = Option.isSome(signedIn)
            ? yield* Effect.result(client.subscriptions)
            : Result.succeed<ReadonlyArray<Subscription>>([]);

          const authFailure = Result.isFailure(token)
            ? Option.some(failureStatus(token.failure))
            : Result.isFailure(subscribed)
              ? Option.some(failureStatus(subscribed.failure))
              : Option.none<SourceStatus>();

          // What's wrong with the watch-later playlist, if anything. A
          // playlist that can't be read keeps what it had.
          const playlistProblem: Option.Option<SourceStatus> =
            yield* Option.match(settings.youtube.watchLaterPlaylist, {
              onNone: () =>
                SubscriptionRef.set(playlist, []).pipe(
                  Effect.as(Option.none()),
                ),
              onSome: (playlistId) =>
                Option.isNone(signedIn)
                  ? Effect.succeed(
                      Option.isNone(settings.youtube.google)
                        ? Option.some<SourceStatus>({
                            source: "youtube",
                            state: "error",
                            message: noPlaylistSignIn,
                            checkedAt: now,
                          })
                        : Option.none(),
                    )
                  : client.playlistItems(playlistId).pipe(
                      Effect.flatMap((entries) =>
                        SubscriptionRef.set(playlist, entries),
                      ),
                      Semaphore.withPermit(playlistLock),
                      Effect.andThen(Ref.get(session)),
                      Effect.map((current) =>
                        canChangePlaylists(current)
                          ? Option.none()
                          : Option.some<SourceStatus>({
                              source: "youtube",
                              state: "auth-required",
                              message: `${noPlaylistAccess}. ${signInAgain}`,
                              checkedAt: now,
                            }),
                      ),
                      Effect.catch((error) =>
                        Effect.succeedSome(
                          failureStatus({
                            _tag: error._tag,
                            message: `Couldn't read your watch-later playlist: ${error.message}`,
                          }),
                        ),
                      ),
                    ),
            });

          const problem = Option.orElse(authFailure, () => playlistProblem);

          // The panel links to the playlist, by name once it's been read.
          yield* Option.match(settings.youtube.watchLaterPlaylist, {
            onNone: () => Effect.succeedNone,
            onSome: (playlistId) =>
              (Option.isNone(signedIn)
                ? Effect.succeedNone
                : client
                    .playlistTitle(playlistId)
                    .pipe(Effect.orElseSucceed(() => Option.none<string>()))
              ).pipe(
                Effect.map((title) =>
                  Option.some({
                    url: playlistUrl(playlistId),
                    title: Option.getOrUndefined(title),
                  }),
                ),
              ),
          }).pipe(Effect.flatMap(feed.setWatchLaterPlaylist));

          const trackedChannels = HashMap.fromIterable(
            Arr.map(
              channels,
              ({ id, open, notify }, position) =>
                [id, { open, notify, position }] as const,
            ),
          );

          // Channels in channels.yml, then other subscriptions.
          const targets = Arr.appendAll(
            Arr.map(channels, ({ id }) => id),
            Arr.filter(
              Arr.map(
                Result.getOrElse(subscribed, () => []),
                ({ channelId }) => channelId,
              ),
              (id) => !HashMap.has(trackedChannels, id),
            ),
          );

          if (Arr.isReadonlyArrayEmpty(targets)) {
            yield* feed.setSource(
              Option.getOrElse(problem, () => ({
                source: "youtube",
                state: "disabled",
                message: noChannels,
                checkedAt: now,
              })),
              [],
            );

            return;
          }

          const watched = HashSet.fromIterable(
            (yield* state.get).watched ?? [],
          );

          const before = Arr.filter(
            (yield* feed.reported).items,
            ({ item }) => item.source === "youtube" && item.kind !== "saved",
          );

          // Channels in channels.yml are read through the API when their
          // feed fails, which YouTube's feeds often do overnight. Other
          // subscriptions keep what they had, to save quota.
          const results = yield* Effect.forEach(
            targets,
            (id) =>
              client.channelFeed(id).pipe(
                Effect.map((entries) => ({ id, entries, fromApi: false })),
                Effect.catch((error) =>
                  HashMap.has(trackedChannels, id) && client.hasApiKey
                    ? client.channelUploads(id).pipe(
                        Effect.map((entries) => ({
                          id,
                          entries,
                          fromApi: true,
                        })),
                        Effect.mapError(() => error),
                      )
                    : Effect.fail(error),
                ),
                Effect.result,
              ),
            { concurrency: feedConcurrency },
          );

          const failures = Arr.getFailures(results);
          const feeds = Arr.getSuccesses(results);
          const usedApi = Arr.some(feeds, ({ fromApi }) => fromApi);

          const cutoff = DateTime.subtractDuration(now, uploadWindow);

          const isRecent = ({ publishedAt }: FeedEntry) =>
            DateTime.isGreaterThanOrEqualTo(publishedAt, cutoff);

          const abandonedBefore = DateTime.subtractDuration(now, upcomingGrace);

          // Only recent uploads from other subscriptions are looked up, so
          // a long subscription list stays within the daily API quota.
          const entries = Arr.filter(
            Arr.flatMap(feeds, ({ id, entries }) =>
              HashMap.has(trackedChannels, id)
                ? entries
                : Arr.filter(entries, isRecent),
            ),
            ({ videoId }) => !HashSet.has(watched, `youtube:${videoId}`),
          );

          const details = client.hasApiKey
            ? yield* client
                .videos(Arr.map(entries, ({ videoId }) => videoId))
                .pipe(Effect.result)
            : Result.succeed<ReadonlyArray<VideoDetails>>([]);

          const byId = HashMap.fromIterable(
            Arr.map(
              Result.getOrElse(details, () => []),
              (video) => [video.id, video] as const,
            ),
          );

          const fetched = Arr.filterMap(entries, (entry: FeedEntry) => {
            const item = toMediaItem(entry, HashMap.get(byId, entry.videoId));
            const channel = HashMap.get(trackedChannels, entry.channelId);

            const recent =
              item.kind === "upload"
                ? isRecent(entry)
                : item.kind === "live" ||
                  Option.match(Option.fromUndefinedOr(item.publishedAt), {
                    onNone: () => true,
                    onSome: (startsAt) =>
                      DateTime.isGreaterThanOrEqualTo(
                        startsAt,
                        abandonedBefore,
                      ),
                  });

            // Upcoming streams only show for channels in channels.yml.
            const shown =
              recent && (Option.isSome(channel) || item.kind !== "upcoming");

            return shown
              ? Result.succeed<FeedItem>(
                  Option.match(channel, {
                    onNone: () => ({ item, tracked: false, autoOpen: false }),
                    onSome: ({ open, position }) => ({
                      item,
                      tracked: true,
                      position,
                      autoOpen: open,
                    }),
                  }),
                )
              : Result.failVoid;
          });

          // A channel that failed this time keeps what it had, so its
          // uploads don't come back as new next time.
          const failedChannels = HashSet.fromIterable(
            Arr.filterMap(results, (result, index) =>
              Result.isFailure(result)
                ? Result.fromOption(Arr.get(targets, index), () => undefined)
                : Result.failVoid,
            ),
          );

          const kept = Arr.filter(before, ({ item }) =>
            HashSet.has(failedChannels, item.channel?.id ?? ""),
          );

          const items = Arr.appendAll(fetched, kept);

          const okStatus: SourceStatus =
            Option.isSome(settings.youtube.google) && Option.isNone(signedIn)
              ? {
                  source: "youtube",
                  state: "ok",
                  message: signInMessage,
                  checkedAt: now,
                }
              : client.hasApiKey
                ? { source: "youtube", state: "ok", checkedAt: now }
                : {
                    source: "youtube",
                    state: "ok",
                    message: noApiKey,
                    checkedAt: now,
                  };

          const status = Option.getOrElse(problem, (): SourceStatus => {
            // Only other subscriptions are left out while the feeds are down.
            const feedsDown =
              usedApi &&
              !Arr.some(Arr.fromIterable(failedChannels), (id) =>
                HashMap.has(trackedChannels, id),
              );

            if (Arr.isReadonlyArrayNonEmpty(failures) && !feedsDown) {
              return {
                source: "youtube",
                state: "error",
                message: `Couldn't read ${failures.length} of ${targets.length} channels: ${failures[0].message}`,
                checkedAt: now,
              };
            }

            if (Result.isFailure(details)) {
              return {
                source: "youtube",
                state: "error",
                message: details.failure.message,
                checkedAt: now,
              };
            }

            return usedApi
              ? {
                  source: "youtube",
                  state: "ok",
                  message: feedsDownMessage,
                  checkedAt: now,
                }
              : okStatus;
          });

          const previousKind = HashMap.fromIterable(
            Arr.map(before, ({ item }) => [item.id, item.kind] as const),
          );

          yield* feed.setSource(status, items);

          const startup = !(yield* Ref.getAndSet(started, true));

          const known = yield* Ref.getAndUpdate(knownChannels, (set) =>
            HashSet.union(
              set,
              HashSet.fromIterable(Arr.map(feeds, ({ id }) => id)),
            ),
          );

          // New items, and upcoming streams that have just gone live.
          const fresh = Arr.filter(fetched, ({ item }) =>
            Option.match(HashMap.get(previousKind, item.id), {
              onNone: () =>
                startup || HashSet.has(known, item.channel?.id ?? ""),
              onSome: (kind: MediaKind) =>
                item.kind === "live" && kind !== "live",
            }),
          );

          const isLive = ({ item }: FeedItem) => item.kind === "live";

          // Only channels in channels.yml are announced, for the kinds their
          // notify settings ask for.
          const wanted = ({ item }: FeedItem) =>
            Option.exists(
              HashMap.get(trackedChannels, item.channel?.id ?? ""),
              ({ notify }) =>
                item.kind === "live"
                  ? notify.live
                  : item.kind === "upload" && notify.uploads,
            );

          // At startup a week of uploads is new, so only live streams are
          // announced, and only when notify_on_startup is set.
          const toAnnounce = Arr.filter(
            startup
              ? settings.notifyOnStartup
                ? Arr.filter(fresh, isLive)
                : []
              : fresh,
            wanted,
          );

          const toOpen = itemsToOpen({
            asked: open,
            startup,
            enabled: autoOpenEnabled(yield* state.get),
            items,
            fresh,
          });

          yield* Effect.forEach(toAnnounce, announce, { discard: true });

          yield* Effect.forEach(toOpen, ({ item }) => desktop.open(item.url), {
            discard: true,
          });
        },
        Effect.catchTags({
          ConfigError: (error) =>
            Effect.flatMap(DateTime.now, (checkedAt) =>
              feed.setStatus({
                source: "youtube",
                state: "error",
                message: error.message,
                checkedAt,
              }),
            ),
        }),
        Semaphore.withPermit(checking),
      );

      const requestCheck = Queue.offer(trigger, undefined).pipe(Effect.asVoid);

      // Checks, then waits for the poll interval or something that wants a
      // check sooner, such as a channel change or waking from sleep.
      yield* Effect.gen(function* () {
        yield* check(false);
        const { quietHours, youtube } = yield* config.settings;

        yield* Queue.take(trigger).pipe(
          Effect.timeoutOrElse({
            duration: yield* pollDelay(
              quietHours,
              youtube.pollInterval,
              youtube.quietPollInterval,
            ),
            orElse: () => Effect.void,
          }),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("YouTube check failed", cause).pipe(
            Effect.andThen(Effect.sleep(Duration.minutes(1))),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );

      yield* wakeups.pipe(
        Stream.runForEach(() => requestCheck),
        Effect.forkScoped,
      );

      const toSourceError = (error: { readonly message: string }) =>
        youtubeError(error.message);

      const saveTokens = Effect.fn("YouTubeSource.saveTokens")(function* (
        tokens: GoogleTokens,
      ) {
        if (Option.isNone(tokens.refreshToken)) {
          return yield* new YouTubeAuthError({
            message: "Google sent no refresh token",
          });
        }

        const refreshToken = Redacted.value(tokens.refreshToken.value);

        yield* state.update((previous) => ({
          ...previous,
          youtube: { refreshToken },
        }));

        yield* Ref.set(session, Option.some(tokens));
      });

      const signIn = Effect.gen(function* () {
        const settings = yield* config.settings.pipe(
          Effect.mapError(toSourceError),
        );

        if (Option.isNone(settings.youtube.google)) {
          return yield* youtubeError(noGoogleClient);
        }

        const google = settings.youtube.google.value;

        // Only one sign-in listens at a time.
        yield* FiberHandle.clear(signInHandle);

        const scope = yield* Scope.make();
        const signInState = crypto.randomUUID();

        const code = yield* listenForCode(youtubeSignIn, signInState).pipe(
          Scope.provide(scope),
          Effect.onError(() => Scope.close(scope, Exit.void)),
        );

        yield* FiberHandle.run(
          signInHandle,
          Deferred.await(code).pipe(
            Effect.timeoutOrElse({
              duration: signInTimeout,
              orElse: () => Effect.fail(youtubeError("sign-in timed out")),
            }),
            Effect.flatMap((code) =>
              exchangeCode(google, {
                code,
                redirectUri: youtubeSignIn.redirectUri,
              }).pipe(provideHttp),
            ),
            Effect.flatMap(saveTokens),
            Effect.andThen(Effect.logInfo("Signed in to Google")),
            Effect.andThen(requestCheck),
            Effect.andThen(desktop.notify({ title: "Signed in to Google" })),
            Effect.catch((error) =>
              Effect.logWarning("Google sign-in failed", error.message).pipe(
                Effect.andThen(
                  desktop.notify({
                    title: "Google sign-in failed",
                    body: error.message,
                  }),
                ),
              ),
            ),
            Effect.ensuring(Scope.close(scope, Exit.void)),
          ),
        );

        const url = authorizeUrl({
          clientId: google.clientId,
          redirectUri: youtubeSignIn.redirectUri,
          state: signInState,
          // Changing the watch-later playlist needs more than reading.
          scope: Option.isSome(settings.youtube.watchLaterPlaylist)
            ? manageScope
            : requiredScope,
        });

        yield* desktop.open(url);

        return url;
      }).pipe(Effect.withSpan("YouTubeSource.signIn"));

      const candidates = Effect.gen(function* () {
        const token = yield* accessToken;

        if (Option.isNone(token)) {
          return yield* youtubeError(signInMessage);
        }

        const client = yield* makeYouTubeClient({
          apiKey: Option.none(),
          accessToken: token,
        }).pipe(provideHttp);

        const subscriptions = yield* client.subscriptions;

        const tracked = HashSet.fromIterable(
          Arr.map((yield* config.channels).youtube, ({ id }) => id),
        );

        return Arr.sort(
          Arr.filterMap(subscriptions, ({ channelId, title }) =>
            HashSet.has(tracked, channelId)
              ? Result.failVoid
              : Result.succeed<ChannelCandidate>({ name: channelId, title }),
          ),
          candidateOrder,
        );
      }).pipe(
        Effect.mapError(toSourceError),
        Effect.withSpan("YouTubeSource.candidates"),
      );

      const addChannel = Effect.fn("YouTubeSource.addChannel")(function* (
        value: string,
        open: Option.Option<boolean>,
        notify: ChannelNotify,
      ) {
        const id = channelIdFrom(value);

        const settings = yield* config.settings.pipe(
          Effect.mapError(toSourceError),
        );

        const client = yield* makeYouTubeClient({
          apiKey: settings.youtube.apiKey,
        }).pipe(provideHttp);

        yield* client
          .channelFeed(id)
          .pipe(
            Effect.mapError((error) =>
              youtubeError(
                error.status === 404
                  ? `There's no YouTube channel with the ID ${id}. Use the ID that starts with UC, not a handle.`
                  : error.message,
              ),
            ),
          );

        yield* config
          .updateChannels((channels) =>
            Effect.succeed({
              ...channels,
              youtube: Option.match(
                Arr.findFirstIndex(
                  channels.youtube,
                  (channel) => channel.id === id,
                ),
                {
                  onNone: () =>
                    Arr.append(channels.youtube, {
                      id,
                      open: Option.getOrElse(open, () => false),
                      notify: {
                        live: notify.live ?? true,
                        uploads: notify.uploads ?? false,
                      },
                    }),
                  onSome: (index) =>
                    Arr.map(channels.youtube, (channel, at) =>
                      at === index
                        ? {
                            ...channel,
                            open: Option.getOrElse(open, () => channel.open),
                            notify: {
                              live: notify.live ?? channel.notify.live,
                              uploads: notify.uploads ?? channel.notify.uploads,
                            },
                          }
                        : channel,
                    ),
                },
              ),
            }),
          )
          .pipe(Effect.mapError(toSourceError));

        yield* requestCheck;
      });

      const removeChannel = Effect.fn("YouTubeSource.removeChannel")(function* (
        value: string,
      ) {
        const id = channelIdFrom(value);

        yield* config
          .updateChannels((channels) => {
            const youtube = Arr.filter(
              channels.youtube,
              (channel) => channel.id !== id,
            );

            return youtube.length === channels.youtube.length
              ? Effect.fail(youtubeError(`${id} isn't in channels.yml`))
              : Effect.succeed({ ...channels, youtube });
          })
          .pipe(Effect.mapError(toSourceError));

        yield* requestCheck;
      });

      // A rejected sign-in also shows in the feed, so the panel offers to
      // sign in again.
      const playlistErrors = <A, R>(
        effect: Effect.Effect<
          A,
          ConfigError | SourceError | YouTubeError | YouTubeAuthError,
          R
        >,
      ) =>
        effect.pipe(
          Effect.catchTag("YouTubeAuthError", (error) =>
            Effect.flatMap(DateTime.now, (checkedAt) =>
              feed.setStatus({
                source: "youtube",
                state: "auth-required",
                message: `${error.message}. ${signInAgain}`,
                checkedAt,
              }),
            ).pipe(
              Effect.andThen(
                Effect.fail(youtubeError(`${error.message}. ${signInAgain}`)),
              ),
            ),
          ),
          Effect.mapError(toSourceError),
        );

      // The signed-in client and the playlist, or None when there's no
      // playlist set.
      const playlistAccess = Effect.gen(function* () {
        const { youtube } = yield* config.settings;

        if (Option.isNone(youtube.watchLaterPlaylist)) {
          return Option.none();
        }

        const token = yield* accessToken;

        if (Option.isNone(token)) {
          return yield* youtubeError(
            Option.isNone(youtube.google)
              ? noPlaylistSignIn
              : "Run upnext auth youtube to use your watch-later playlist",
          );
        }

        const client = yield* makeYouTubeClient({
          apiKey: Option.none(),
          accessToken: token,
        }).pipe(provideHttp);

        return Option.some({
          client,
          playlistId: youtube.watchLaterPlaylist.value,
        });
      });

      const requirePlaylistAccess = Effect.flatMap(
        Ref.get(session),
        (current) =>
          canChangePlaylists(current)
            ? Effect.void
            : Effect.fail(new YouTubeAuthError({ message: noPlaylistAccess })),
      );

      const saveToWatchLater = Effect.fn("YouTubeSource.saveToWatchLater")(
        function* (videoId: string) {
          const access = yield* playlistAccess;

          if (Option.isNone(access)) {
            return Option.none<MediaItem>();
          }

          const { client, playlistId } = access.value;

          const entry = yield* Effect.gen(function* () {
            const existing = Arr.findFirst(
              yield* SubscriptionRef.get(playlist),
              (each) => each.videoId === videoId,
            );

            if (Option.isSome(existing)) {
              return existing.value;
            }

            yield* requirePlaylistAccess;

            const added = yield* client.addToPlaylist(playlistId, videoId);

            yield* SubscriptionRef.update(playlist, Arr.append(added));

            return added;
          }).pipe(Semaphore.withPermit(playlistLock));

          return Option.some(toSavedItem(entry));
        },
        playlistErrors,
      );

      const removeFromWatchLater = Effect.fn(
        "YouTubeSource.removeFromWatchLater",
      )(function* (ids: ReadonlyArray<string>) {
        const wanted = HashSet.fromIterable(ids);

        const isWanted = ({ videoId }: PlaylistEntry) =>
          HashSet.has(wanted, `youtube:${videoId}`);

        if (!Arr.some(yield* SubscriptionRef.get(playlist), isWanted)) {
          return;
        }

        const access = yield* playlistAccess;

        if (Option.isNone(access)) {
          return;
        }

        const { client } = access.value;

        yield* Effect.gen(function* () {
          const entries = Arr.filter(
            yield* SubscriptionRef.get(playlist),
            isWanted,
          );

          yield* requirePlaylistAccess;

          // One already removed on YouTube is gone either way.
          yield* Effect.forEach(
            entries,
            ({ itemId }) =>
              client
                .removeFromPlaylist(itemId)
                .pipe(
                  Effect.catchTag("YouTubeError", (error) =>
                    error.status === 404 ? Effect.void : Effect.fail(error),
                  ),
                ),
            { concurrency: feedConcurrency, discard: true },
          );

          yield* SubscriptionRef.update(playlist, (current) =>
            Arr.filter(current, (entry) => !isWanted(entry)),
          );
        }).pipe(Semaphore.withPermit(playlistLock));
      }, playlistErrors);

      return YouTubeSource.of({
        recheck: check,
        signIn,
        candidates,
        addChannel,
        removeChannel,
        watchLater: Stream.map(
          SubscriptionRef.changes(playlist),
          Arr.map(toSavedItem),
        ),
        saveToWatchLater,
        removeFromWatchLater,
      });
    }),
  );
}
