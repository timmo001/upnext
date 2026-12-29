import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Ref,
  Result,
  Schema,
  Stream,
  String as Str,
  Struct,
  SynchronizedRef,
} from "effect";
import { MediaItem } from "@timmo001/effect-upnext-shared";
import { resolvePaths, writePrivate } from "../config/Config.js";

export class StateError extends Schema.TaggedError<StateError>()("StateError", {
  message: Schema.String,
}) {}

const tokenFields = {
  twitch: Schema.optional(
    Schema.Struct({
      accessToken: Schema.optional(Schema.String),
      refreshToken: Schema.optional(Schema.String),
    }),
  ),
  youtube: Schema.optional(
    Schema.Struct({
      refreshToken: Schema.optional(Schema.String),
    }),
  ),
};

const libraryFields = {
  // Item IDs marked watched.
  watched: Schema.optional(Schema.Array(Schema.String)),
  // Items saved to watch later.
  saved: Schema.optional(Schema.Array(MediaItem)),
};

// What the daemon writes for itself, kept apart from the files you edit.
// Tokens stay in state.json on each machine. The library (watched and saved)
// has its own file, so it can be synced between machines.
export const State = Schema.Struct({ ...tokenFields, ...libraryFields });

export type State = typeof State.Type;

export const Library = Schema.Struct(libraryFields);

export type Library = typeof Library.Type;

const StateJson = Schema.fromJsonString(Schema.toCodecJson(State));

const LibraryJson = Schema.fromJsonString(Schema.toCodecJson(Library));

export const readState = Effect.fn("readState")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(file))) {
    return {} satisfies State;
  }

  return yield* Schema.decodeEffect(StateJson)(yield* fs.readFileString(file));
});

export const writeState = Effect.fn("writeState")(function* (
  file: string,
  state: State,
) {
  yield* writePrivate(
    file,
    `${yield* Schema.encodeEffect(StateJson)(state)}\n`,
  );
});

const encodeLibrary = (state: State) =>
  Schema.encodeEffect(LibraryJson)(Struct.pick(state, ["watched", "saved"]));

// The library file's text and contents, or None when there isn't one.
const readLibrary = Effect.fn("readLibrary")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(file))) {
    return Option.none();
  }

  const text = yield* fs.readFileString(file);

  return Option.some({
    text,
    library: yield* Schema.decodeEffect(LibraryJson)(text),
  });
});

// Another machine can mark things watched while this daemon runs, so its
// watched IDs are added to ours. Saved items follow the file, so removing one
// elsewhere removes it here too.
export const mergeLibrary = (state: State, library: Library): State => ({
  ...state,
  watched: Arr.union(state.watched ?? [], library.watched ?? []),
  saved: library.saved ?? [],
});

export interface UpnextStateService {
  readonly get: Effect.Effect<State>;
  readonly update: (
    f: (state: State) => State,
  ) => Effect.Effect<void, StateError>;
  // Emits after the library changes on disk, such as when it syncs.
  readonly libraryChanges: Stream.Stream<void>;
}

export class UpnextState extends Context.Service<
  UpnextState,
  UpnextStateService
>()("UpnextState") {
  static readonly layer = Layer.effect(
    UpnextState,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateFile, dataDirectory, libraryFile } = yield* resolvePaths();

      const provide = <A, E>(
        effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
      ) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );

      const toStateError =
        (action: string, file: string) =>
        (cause: { readonly message: string }) =>
          new StateError({ message: `${action} ${file}: ${cause.message}` });

      // A library that can't be read is left alone rather than overwritten,
      // as it may be partway through syncing.
      const loadLibrary = readLibrary(libraryFile).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(`Couldn't read ${libraryFile}`, cause.message),
        ),
        Effect.result,
        provide,
      );

      const saved = yield* readState(stateFile).pipe(
        Effect.mapError(toStateError("read", stateFile)),
        provide,
      );

      const onDisk = yield* loadLibrary;
      const loaded = Result.isSuccess(onDisk) ? onDisk.success : Option.none();

      const initial = Option.match(loaded, {
        onNone: () => saved,
        onSome: ({ library }) =>
          mergeLibrary(saved, {
            ...library,
            // Keeps anything still saved in an older state.json.
            saved: Arr.unionWith(
              library.saved ?? [],
              saved.saved ?? [],
              (a, b) => a.id === b.id,
            ),
          }),
      });

      // The library file's text as this daemon last read or wrote it, so its
      // own writes don't count as changes.
      const lastLibraryText = yield* Ref.make(
        Option.match(loaded, { onNone: () => "", onSome: ({ text }) => text }),
      );

      const writeLibrary = Effect.fn("UpnextState.writeLibrary")(function* (
        text: string,
      ) {
        if (text === (yield* Ref.get(lastLibraryText))) {
          return;
        }

        yield* writePrivate(libraryFile, text).pipe(
          Effect.mapError(toStateError("write", libraryFile)),
          provide,
        );

        yield* Ref.set(lastLibraryText, text);
      });

      // An older state.json holds the only copy until a start can read library.json.
      const unmigrated: Library = Result.isFailure(onDisk)
        ? Struct.pick(saved, ["watched", "saved"])
        : {};

      const writeTokens = (state: State) =>
        writeState(stateFile, {
          ...Struct.omit(state, ["watched", "saved"]),
          ...unmigrated,
        }).pipe(Effect.mapError(toStateError("write", stateFile)), provide);

      // Moves the library out of an older state.json on the first start.
      // Leave an unreadable library untouched until it finishes syncing.
      if (Result.isSuccess(onDisk)) {
        const libraryText = yield* encodeLibrary(initial).pipe(
          Effect.mapError(toStateError("encode", libraryFile)),
        );

        yield* writeLibrary(libraryText);

        if (saved.watched !== undefined || saved.saved !== undefined) {
          yield* writeTokens(initial);
        }
      }

      const ref = yield* SynchronizedRef.make(initial);
      const changes = yield* PubSub.unbounded<void>();

      const libraryChanged = (before: State, after: State) =>
        after.watched !== before.watched || after.saved !== before.saved;

      // Writes happen inside the ref's lock, so the files match memory. The
      // library is read first, so a change synced from another machine isn't
      // overwritten.
      const update = (f: (state: State) => State) =>
        SynchronizedRef.updateEffect(ref, (current) =>
          Effect.gen(function* () {
            const onDisk = yield* loadLibrary;

            const fresh = Result.isSuccess(onDisk)
              ? Option.match(onDisk.success, {
                  onNone: () => current,
                  onSome: ({ library }) => mergeLibrary(current, library),
                })
              : current;

            const next = f(fresh);

            if (libraryChanged(fresh, next)) {
              if (Result.isFailure(onDisk)) {
                return yield* toStateError("read", libraryFile)(onDisk.failure);
              }

              yield* writeLibrary(
                yield* encodeLibrary(next).pipe(
                  Effect.mapError(toStateError("encode", libraryFile)),
                ),
              );
            }

            if (
              next.twitch !== current.twitch ||
              next.youtube !== current.youtube
            ) {
              yield* writeTokens(next);
            }

            return next;
          }),
        ).pipe(Effect.withSpan("UpnextState.update"));

      const reload = SynchronizedRef.modifyEffect(ref, (current) =>
        Effect.gen(function* () {
          const onDisk = yield* loadLibrary;

          if (
            Result.isFailure(onDisk) ||
            Option.isNone(onDisk.success) ||
            onDisk.success.value.text === (yield* Ref.get(lastLibraryText))
          ) {
            return [false, current] as const;
          }

          yield* Ref.set(lastLibraryText, onDisk.success.value.text);

          return [
            true,
            mergeLibrary(current, onDisk.success.value.library),
          ] as const;
        }),
      ).pipe(
        Effect.flatMap((changed) =>
          changed
            ? Effect.logInfo("Library changed on disk, reloaded it").pipe(
                Effect.andThen(PubSub.publish(changes, undefined)),
              )
            : Effect.void,
        ),
      );

      // When both machines change the library before it syncs, Syncthing
      // keeps the copy changed last and renames the other to
      // library.sync-conflict-<date>-<time>-<device>.json. Watched IDs only
      // ever grow, so the other copy's are added back and the copy removed.
      const isConflictCopy = (name: string) =>
        Str.startsWith(`${path.basename(libraryFile, ".json")}.sync-conflict-`)(
          name,
        ) && Str.endsWith(".json")(name);

      const readConflicts = fs.readDirectory(dataDirectory).pipe(
        Effect.map(Arr.filter(isConflictCopy)),
        Effect.flatMap((names) =>
          Effect.forEach(names, (name) => {
            const file = path.join(dataDirectory, name);

            return readLibrary(file).pipe(
              Effect.map(Option.map(({ library }) => ({ file, library }))),
              Effect.catch((cause) =>
                Effect.logWarning(`Couldn't read ${file}`, cause.message).pipe(
                  Effect.as(Option.none()),
                ),
              ),
            );
          }),
        ),
        Effect.map(Arr.getSomes),
        Effect.catch((cause) =>
          Effect.logWarning(
            `Couldn't look for conflicts in ${dataDirectory}`,
            cause.message,
          ).pipe(Effect.as([])),
        ),
        provide,
      );

      const absorbConflicts = SynchronizedRef.modifyEffect(ref, (current) =>
        Effect.gen(function* () {
          const conflicts = yield* readConflicts;

          if (!Arr.isReadonlyArrayNonEmpty(conflicts)) {
            return [false, current] as const;
          }

          const onDisk = yield* loadLibrary;

          if (Result.isFailure(onDisk)) {
            return [false, current] as const;
          }

          const fresh = Option.match(onDisk.success, {
            onNone: () => current,
            onSome: ({ library }) => mergeLibrary(current, library),
          });

          const next: State = {
            ...fresh,
            watched: Arr.union(
              fresh.watched ?? [],
              Arr.flatMap(conflicts, ({ library }) => library.watched ?? []),
            ),
          };

          yield* writeLibrary(
            yield* encodeLibrary(next).pipe(
              Effect.mapError(toStateError("encode", libraryFile)),
            ),
          );

          yield* Effect.forEach(
            conflicts,
            ({ file }) =>
              fs
                .remove(file)
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning(`Couldn't remove ${file}`, cause.message),
                  ),
                ),
            { discard: true },
          );

          yield* Effect.logInfo(
            "Added back what was watched in sync conflict copies",
            conflicts.length,
          );

          return [true, next] as const;
        }),
      ).pipe(
        Effect.flatMap((changed) =>
          changed ? PubSub.publish(changes, undefined) : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning("Couldn't merge library conflicts", error.message),
        ),
      );

      // Watches the directory rather than the file, as sync tools replace the
      // file instead of writing to it.
      yield* fs.makeDirectory(dataDirectory, { recursive: true, mode: 0o700 });

      yield* absorbConflicts;

      yield* fs.watch(dataDirectory).pipe(
        Stream.filter((event) => {
          const name = path.basename(event.path);

          return name === path.basename(libraryFile) || isConflictCopy(name);
        }),
        Stream.debounce(Duration.millis(500)),
        Stream.runForEach(() => Effect.andThen(reload, absorbConflicts)),
        Effect.catch((cause) =>
          Effect.logWarning(
            `Stopped watching ${dataDirectory} for library changes`,
            cause.message,
          ),
        ),
        Effect.forkScoped,
      );

      return UpnextState.of({
        get: SynchronizedRef.get(ref),
        update,
        libraryChanges: Stream.fromPubSub(changes),
      });
    }),
  );
}
