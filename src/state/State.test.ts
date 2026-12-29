import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { readState, UpnextState } from "./State.js";

const savedItem = {
  id: "link:one",
  source: "link",
  kind: "saved",
  title: "One",
  url: "https://example.com/one",
  publishedAt: "2026-10-01T00:00:00.000Z",
};

const tokens = { twitch: { accessToken: "access", refreshToken: "refresh" } };

// What a file holds, with saved items reduced to their IDs.
const summarise = (file: string) =>
  Effect.map(readState(file), ({ twitch, watched, saved }) => ({
    twitch,
    watched,
    saved: saved?.map((item) => item.id),
  }));

describe("UpnextState", () => {
  test("moves the library out of state.json and merges synced changes", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const stateFile = path.join(root, "state", "upnext", "state.json");
        const libraryFile = path.join(root, "data", "upnext", "library.json");

        yield* fs.makeDirectory(path.dirname(stateFile), { recursive: true });
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            ...tokens,
            watched: ["a", "b"],
            saved: [savedItem],
          }),
        );

        return yield* Effect.gen(function* () {
          const state = yield* UpnextState;

          const moved = {
            state: yield* summarise(stateFile),
            library: yield* summarise(libraryFile),
          };

          // Another machine marks "c" watched and removes the saved item.
          yield* fs.writeFileString(
            libraryFile,
            JSON.stringify({ watched: ["a", "c"], saved: [] }),
          );

          yield* state.update((current) => ({
            ...current,
            watched: [...(current.watched ?? []), "d"],
          }));

          return {
            moved,
            merged: yield* summarise(libraryFile),
            tokens: yield* summarise(stateFile),
          };
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({
              HOME: root,
              XDG_STATE_HOME: path.join(root, "state"),
              XDG_DATA_HOME: path.join(root, "data"),
            }),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    const onlyTokens = { ...tokens, watched: undefined, saved: undefined };

    expect(result.moved).toEqual({
      state: onlyTokens,
      library: {
        twitch: undefined,
        watched: ["a", "b"],
        saved: ["link:one"],
      },
    });

    expect(result.merged).toEqual({
      twitch: undefined,
      watched: ["a", "b", "c", "d"],
      saved: [],
    });

    expect(result.tokens).toEqual(onlyTokens);
  });

  test("adds back what was watched in a Syncthing conflict copy", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const dataDirectory = path.join(root, "data", "upnext");
        const libraryFile = path.join(dataDirectory, "library.json");

        const conflictFile = path.join(
          dataDirectory,
          "library.sync-conflict-20261023-080337-GWRJZI7.json",
        );

        yield* fs.makeDirectory(dataDirectory, { recursive: true });
        yield* fs.writeFileString(
          libraryFile,
          JSON.stringify({ watched: ["a", "b"] }),
        );
        yield* fs.writeFileString(
          conflictFile,
          JSON.stringify({ watched: ["a", "c"] }),
        );

        return yield* Effect.gen(function* () {
          yield* UpnextState;

          return {
            library: yield* summarise(libraryFile),
            conflictLeft: yield* fs.exists(conflictFile),
          };
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({
              HOME: root,
              XDG_STATE_HOME: path.join(root, "state"),
              XDG_DATA_HOME: path.join(root, "data"),
            }),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    expect(result).toEqual({
      library: { twitch: undefined, watched: ["a", "b", "c"], saved: [] },
      conflictLeft: false,
    });
  });

  test("leaves an unreadable library and its conflict copies alone until it can be read", async () => {
    const partial = '{"watched":["a","b"';

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const stateFile = path.join(root, "state", "upnext", "state.json");
        const dataDirectory = path.join(root, "data", "upnext");
        const libraryFile = path.join(dataDirectory, "library.json");

        const conflictFile = path.join(
          dataDirectory,
          "library.sync-conflict-20261023-080337-GWRJZI7.json",
        );

        yield* fs.makeDirectory(dataDirectory, { recursive: true });
        yield* fs.writeFileString(libraryFile, partial);
        yield* fs.writeFileString(
          conflictFile,
          JSON.stringify({ watched: ["a", "c"] }),
        );

        return yield* Effect.gen(function* () {
          const state = yield* UpnextState;

          const afterStartup = {
            raw: yield* fs.readFileString(libraryFile),
            conflictLeft: yield* fs.exists(conflictFile),
          };

          yield* state.update((current) => ({ ...current, ...tokens }));

          const afterTokenUpdate = {
            raw: yield* fs.readFileString(libraryFile),
            tokens: yield* summarise(stateFile),
          };

          const libraryError = yield* state
            .update((current) => ({
              ...current,
              watched: [...(current.watched ?? []), "d"],
            }))
            .pipe(Effect.flip);

          const afterFailedUpdate = yield* fs.readFileString(libraryFile);

          // Once the library finishes syncing, updates merge as normal.
          yield* fs.writeFileString(
            libraryFile,
            JSON.stringify({ watched: ["a", "b"], saved: [savedItem] }),
          );

          yield* state.update((current) => ({
            ...current,
            watched: [...(current.watched ?? []), "d"],
          }));

          return {
            afterStartup,
            afterTokenUpdate,
            libraryError: libraryError.message,
            afterFailedUpdate,
            recovered: yield* summarise(libraryFile),
          };
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({
              HOME: root,
              XDG_STATE_HOME: path.join(root, "state"),
              XDG_DATA_HOME: path.join(root, "data"),
            }),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    expect(result.afterStartup).toEqual({ raw: partial, conflictLeft: true });
    expect(result.afterTokenUpdate).toEqual({
      raw: partial,
      tokens: { ...tokens, watched: undefined, saved: undefined },
    });
    expect(result.libraryError).toContain("read");
    expect(result.afterFailedUpdate).toBe(partial);
    expect(result.recovered).toEqual({
      twitch: undefined,
      watched: ["a", "b", "d"],
      saved: ["link:one"],
    });
  });

  test("writes back a watched ID missing from disk on a token-only update", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const libraryFile = path.join(root, "data", "upnext", "library.json");

        yield* fs.makeDirectory(path.dirname(libraryFile), { recursive: true });
        yield* fs.writeFileString(
          libraryFile,
          JSON.stringify({ watched: ["a", "b"] }),
        );

        return yield* Effect.gen(function* () {
          const state = yield* UpnextState;

          // Another machine's copy syncs over ours.
          yield* fs.writeFileString(
            libraryFile,
            JSON.stringify({ watched: ["b"] }),
          );

          yield* state.update((current) => ({ ...current, ...tokens }));

          return yield* summarise(libraryFile);
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({
              HOME: root,
              XDG_STATE_HOME: path.join(root, "state"),
              XDG_DATA_HOME: path.join(root, "data"),
            }),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    expect(result.watched).toEqual(["a", "b"]);
  });

  test("moves an older state.json's library once it can be read, so removals stick", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const stateFile = path.join(root, "state", "upnext", "state.json");
        const libraryFile = path.join(root, "data", "upnext", "library.json");

        const config = ConfigProvider.fromEnvRecord({
          HOME: root,
          XDG_STATE_HOME: path.join(root, "state"),
          XDG_DATA_HOME: path.join(root, "data"),
        });

        yield* fs.makeDirectory(path.dirname(stateFile), { recursive: true });
        yield* fs.makeDirectory(path.dirname(libraryFile), { recursive: true });
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            watched: ["old1"],
            saved: [savedItem, { ...savedItem, id: "link:two" }],
          }),
        );
        yield* fs.writeFileString(libraryFile, '{"watched":["x"');

        const recovered = yield* Effect.gen(function* () {
          const state = yield* UpnextState;

          yield* fs.writeFileString(
            libraryFile,
            JSON.stringify({ watched: ["x"] }),
          );

          yield* state.update((current) => ({
            ...current,
            saved: current.saved?.filter((item) => item.id !== savedItem.id),
          }));

          return yield* summarise(stateFile);
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, config),
        );

        return yield* Effect.gen(function* () {
          yield* UpnextState;

          return { recovered, library: yield* summarise(libraryFile) };
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, config),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    expect(result).toEqual({
      recovered: {
        twitch: undefined,
        watched: undefined,
        saved: undefined,
      },
      library: {
        twitch: undefined,
        watched: ["old1", "x"],
        saved: ["link:two"],
      },
    });
  });

  test("keeps an older state.json's library until a restart can move it", async () => {
    const newTokens = {
      twitch: { accessToken: "new-access", refreshToken: "new-refresh" },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectory({ prefix: "upnext-state-" });
        const stateFile = path.join(root, "state", "upnext", "state.json");
        const libraryFile = path.join(root, "data", "upnext", "library.json");

        const config = ConfigProvider.fromEnvRecord({
          HOME: root,
          XDG_STATE_HOME: path.join(root, "state"),
          XDG_DATA_HOME: path.join(root, "data"),
        });

        yield* fs.makeDirectory(path.dirname(stateFile), { recursive: true });
        yield* fs.makeDirectory(path.dirname(libraryFile), { recursive: true });
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            ...tokens,
            watched: ["old1"],
            saved: [savedItem],
          }),
        );
        yield* fs.writeFileString(libraryFile, '{"watched":["x"');

        yield* Effect.gen(function* () {
          const state = yield* UpnextState;

          yield* state.update((current) => ({ ...current, ...newTokens }));
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, config),
        );

        const beforeRestart = yield* summarise(stateFile);

        yield* fs.writeFileString(
          libraryFile,
          JSON.stringify({
            watched: ["x"],
            saved: [{ ...savedItem, id: "link:two" }],
          }),
        );

        return yield* Effect.gen(function* () {
          yield* UpnextState;

          return {
            beforeRestart,
            state: yield* summarise(stateFile),
            library: yield* summarise(libraryFile),
          };
        }).pipe(
          Effect.provide(UpnextState.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, config),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
    );

    expect(result).toEqual({
      beforeRestart: {
        ...newTokens,
        watched: ["old1"],
        saved: ["link:one"],
      },
      state: { ...newTokens, watched: undefined, saved: undefined },
      library: {
        twitch: undefined,
        watched: ["old1", "x"],
        saved: ["link:two", "link:one"],
      },
    });
  });
});
