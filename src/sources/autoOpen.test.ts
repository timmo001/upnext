import { BunFileSystem, BunPath, BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Layer, Path, Ref } from "effect";
import { FetchHttpClient } from "effect/http";
import { Socket } from "effect/socket";
import { UpnextConfig } from "../config/Config.js";
import { Desktop } from "../desktop/Desktop.js";
import { FeedStore } from "../feed/Feed.js";
import { UpnextState } from "../state/State.js";
import { TwitchSource } from "./Twitch.js";
import { YouTubeSource } from "./YouTube.js";

const youtubeChannel = "UC0000000000000000000000";

const config = `
twitch:
  client_id: client
  client_secret: secret
youtube:
  api_key: key
`;

const channels = `
twitch:
  - name: alpha
    open: true
  - name: beta
    open: true
youtube:
  - id: ${youtubeChannel}
    open: true
`;

interface Live {
  twitch: Array<string>;
  youtube: Array<string>;
}

// Twitch and YouTube, with whatever `live` names broadcasting.
const platforms = (live: Live) =>
  Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.pathname === "/oauth2/validate") {
        return Response.json({
          client_id: "client",
          login: "me",
          user_id: "1",
          expires_in: 5000,
          scopes: ["user:read:follows"],
        });
      }

      if (url.pathname === "/helix/streams") {
        const logins = url.searchParams.getAll("user_login");

        return Response.json({
          data: live.twitch
            .filter((login) => logins.includes(login))
            .map((login) => ({
              id: login,
              user_id: login,
              user_login: login,
              user_name: login,
              game_name: "",
              title: "Live",
              started_at: "2026-01-01T00:00:00Z",
              thumbnail_url: "",
              viewer_count: 1,
            })),
        });
      }

      if (url.pathname.startsWith("/helix/")) {
        return Response.json({ data: [] });
      }

      if (url.pathname === "/feeds/videos.xml") {
        const entries = live.youtube.map(
          (id) =>
            `<entry><yt:videoId>${id}</yt:videoId><yt:channelId>${youtubeChannel}</yt:channelId><title>Live</title><author><name>Channel</name></author><published>2026-01-01T00:00:00Z</published></entry>`,
        );

        return new Response(`<feed>${entries.join("")}</feed>`);
      }

      return Response.json({
        items: live.youtube.map((id) => ({
          id,
          snippet: {
            title: "Live",
            channelId: youtubeChannel,
            channelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
            liveBroadcastContent: "live",
          },
        })),
      });
    },
    { preconnect: () => {} },
  );

describe("auto-open switch", () => {
  test("holds back both sources' new live channels, but not a person's ask", async () => {
    const live: Live = { twitch: [], youtube: [] };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-open-" });

        const write = (file: string, text: string) =>
          Effect.andThen(
            fs.makeDirectory(path.dirname(path.join(root, file)), {
              recursive: true,
            }),
            fs.writeFileString(path.join(root, file), text),
          );

        yield* write("config/upnext/config.yml", config);
        yield* write("config/upnext/channels.yml", channels);
        yield* write(
          "state/upnext/state.json",
          JSON.stringify({ twitch: { accessToken: "token" } }),
        );

        const opened = yield* Ref.make<ReadonlyArray<string>>([]);
        const took = Ref.getAndSet(opened, []);

        const layer = Layer.mergeAll(
          TwitchSource.layer,
          YouTubeSource.layer,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              UpnextConfig.layer,
              UpnextState.layer,
              FeedStore.layer,
              Layer.succeed(Desktop, {
                notify: () => Effect.void,
                open: (url) => Ref.update(opened, (urls) => [...urls, url]),
              }),
              FetchHttpClient.layer.pipe(
                Layer.provide(
                  Layer.succeed(FetchHttpClient.Fetch, platforms(live)),
                ),
              ),
              // Never used: the fake knows no users, so EventSub has nothing
              // to subscribe to.
              Socket.layerWebSocketConstructorGlobal,
            ),
          ),
          Layer.provide(BunServices.layer),
          Layer.provide(
            Layer.succeed(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({
                HOME: root,
                XDG_CONFIG_HOME: path.join(root, "config"),
                XDG_STATE_HOME: path.join(root, "state"),
                XDG_DATA_HOME: path.join(root, "data"),
              }),
            ),
          ),
        );

        return yield* Effect.gen(function* () {
          const feed = yield* FeedStore;
          const state = yield* UpnextState;
          const twitch = yield* TwitchSource;
          const youtube = yield* YouTubeSource;

          const recheck = (open: boolean) =>
            Effect.andThen(twitch.recheck(open), youtube.recheck(open));

          const setSwitch = (autoOpen: boolean) =>
            state.update((previous) => ({ ...previous, autoOpen }));

          // The first checks, which open nothing.
          while (
            (yield* feed.get).sources.filter(({ state }) => state === "ok")
              .length < 2
          ) {
            yield* Effect.sleep("10 millis");
          }

          yield* setSwitch(false);
          live.twitch = ["alpha"];
          live.youtube = ["first000000"];
          yield* recheck(false);
          const off = yield* took;

          yield* setSwitch(true);
          live.twitch = ["alpha", "beta"];
          live.youtube = ["first000000", "second00000"];
          yield* recheck(false);
          const on = yield* took;

          yield* setSwitch(false);
          yield* recheck(true);
          const asked = yield* took;

          return { off, on, asked };
        }).pipe(Effect.provide(layer));
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;

    expect(result).toEqual({
      off: [],
      on: ["https://www.twitch.tv/beta", watch("second00000")],
      asked: [
        "https://www.twitch.tv/alpha",
        "https://www.twitch.tv/beta",
        watch("first000000"),
        watch("second00000"),
      ],
    });
  });
});
