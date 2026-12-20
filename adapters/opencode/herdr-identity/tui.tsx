import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { badge } from "./identity.mjs";

export default Plugin.define({
  id: "herdr-spawn.identity",
  setup(ctx) {
    if (!process.env.HC_TERMINAL_ID && process.env.HERDR_ENV !== "1") return;
    const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
    return ctx.ui.slot({
      append: "session.composer.top",
      render(props) {
        const [request, setRequest] = createSignal();
        const session = () => ctx.data.session.get(props.sessionID);
        const candidate = createMemo(() => {
          const current = session();
          return current && !current.parentID && !current.metadata?.herdrSpawn ? current.id : undefined;
        });
        createEffect(() => {
          const id = candidate();
          setRequest(undefined);
          if (!id || !/^ses_[A-Za-z0-9]+$/.test(id)) return;
          const file = join(state, "herdr-spawn", "identity", `${id}.json`);
          let disposed = false;
          let retries = 0;
          let timer: ReturnType<typeof setTimeout>;
          onCleanup(() => { disposed = true; clearTimeout(timer); });

          // A running session may become a coordinator at any point in its turn.
          async function sync() {
            try {
              const identity = JSON.parse(await readFile(file, "utf8"));
              const current = session();
              if (disposed || !current || current.id !== id || current.metadata?.herdrSpawn || !badge(current, identity)) return;
              setRequest(identity);
              if (identity.done) return;
              const title = current.title || "";
              if (title !== identity.name && !title.startsWith(`${identity.name} · `)) {
                await ctx.client.session.update({
                  sessionID: current.id,
                  title: title ? `${identity.name} · ${title}` : identity.name,
                });
              }
              const tmp = `${file}.${randomUUID()}.tmp`;
              await writeFile(tmp, JSON.stringify({ ...identity, done: true }), { mode: 0o600, flag: "wx" });
              try {
                await rename(tmp, file);
              } catch (error) {
                await unlink(tmp);
                throw error;
              }
            } catch (error) {
              if (disposed) return;
              if (error instanceof Error && "code" in error && error.code === "ENOENT") timer = setTimeout(sync, 1000);
              else if (retries < 3) timer = setTimeout(sync, 1000 * 2 ** retries++);
              else console.error("[herdr-spawn] could not apply coordinator identity", error);
            }
          }
          void sync();
        });
        return <Show when={badge(session(), request())}>{(item) =>
          <text fg={item().color}>{item().text}</text>
        }</Show>;
      },
    });
  },
});
