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
// Tokens and settings changed while it runs stay in state.json on each
// machine. The library (watched and saved) has its own file, so it can be
// synced between machines.
export const State = Schema.Struct({
  ...tokenFields,
  ...libraryFields,
  // Whether live channels open by themselves. Missing means they do.
  autoOpen: Schema.optional(Schema.Boolean),
});

export type State = typeof State.Type;

export const autoOpenEnabled = (state: State) => state.autoOpen ?? true;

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

      // What an older state.json still holds, until library.json has it too.
      const unmigrated = yield* Ref.make<Library>(
        Struct.pick(saved, ["watched", "saved"]),
      );

      const isUnmigrated = Effect.map(
        Ref.get(unmigrated),
        ({ watched, saved }) => watched !== undefined || saved !== undefined,
      );

      const withLibrary = (
        state: State,
        file: Option.Option<{ readonly library: Library }>,
      ) =>
        Effect.map(Ref.get(unmigrated), (older) =>
          Option.match(file, {
            onNone: () => state,
            onSome: ({ library }) =>
              mergeLibrary(state, {
                ...library,
                // Keeps anything still saved in an older state.json.
                saved: Arr.unionWith(
                  library.saved ?? [],
                  older.saved ?? [],
                  (a, b) => a.id === b.id,
                ),
              }),
          }),
        );

      const initial = yield* withLibrary(saved, loaded);

      // The library file's text as this daemon last read or wrote it, so its
      // own writes don't count as changes.
      const lastLibraryText = yield* Ref.make(
        Option.match(loaded, { onNone: () => "", onSome: ({ text }) => text }),
      );

      const writeTokens = (state: State, keep: Library) =>
        writeState(stateFile, {
          ...Struct.omit(state, ["watched", "saved"]),
          ...keep,
        }).pipe(Effect.mapError(toStateError("write", stateFile)), provide);

      // Writes the library unless the file already holds it, then finishes
      // moving it out of an older state.json.
      const saveLibrary = Effect.fn("UpnextState.saveLibrary")(function* (
        file: Option.Option<{ readonly text: string }>,
        state: State,
      ) {
        const text = yield* encodeLibrary(state).pipe(
          Effect.mapError(toStateError("encode", libraryFile)),
        );

        if (!Option.exists(file, (current) => current.text === text)) {
          yield* writePrivate(libraryFile, text).pipe(
            Effect.mapError(toStateError("write", libraryFile)),
            provide,
          );

          yield* Ref.set(lastLibraryText, text);
        }

        if (yield* isUnmigrated) {
          yield* writeTokens(state, {});
          yield* Ref.set(unmigrated, {});
        }
      });

      // Leave an unreadable library untouched until it finishes syncing.
      if (Result.isSuccess(onDisk)) {
        yield* saveLibrary(onDisk.success, initial);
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
              ? yield* withLibrary(current, onDisk.success)
              : current;

            const next = f(fresh);

            if (Result.isSuccess(onDisk)) {
              yield* saveLibrary(onDisk.success, next);
            } else if (libraryChanged(fresh, next)) {
              return yield* toStateError("read", libraryFile)(onDisk.failure);
            }

            if (
              next.twitch !== current.twitch ||
              next.youtube !== current.youtube ||
              next.autoOpen !== current.autoOpen
            ) {
              yield* writeTokens(next, yield* Ref.get(unmigrated));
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

          const next = yield* withLibrary(current, onDisk.success);

          if (yield* isUnmigrated) {
            yield* saveLibrary(onDisk.success, next).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "Couldn't move the library out of state.json",
                  error.message,
                ),
              ),
            );
          }

          return [true, next] as const;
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

          const fresh = yield* withLibrary(current, onDisk.success);

          const next: State = {
            ...fresh,
            watched: Arr.union(
              fresh.watched ?? [],
              Arr.flatMap(conflicts, ({ library }) => library.watched ?? []),
            ),
          };

          yield* saveLibrary(onDisk.success, next);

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
