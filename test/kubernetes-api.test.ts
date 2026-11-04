import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { V1Status } from "@kubernetes/client-node";
import { runExec } from "../src/sandbox/kubernetes-api.ts";

interface Session {
  command: string[];
  stdout: Writable;
  stderr: Writable;
  stdin: Readable | null;
  status: (s: V1Status) => void;
  socket: FakeSocket;
}

class FakeSocket extends EventEmitter {
  closed = false;
  pings = 0;
  close(): void {
    this.closed = true;
  }
  ping(): void {
    this.pings++;
  }
}

function fakeClient(onSession: (s: Session) => void, connectError?: unknown) {
  return {
    exec(
      _ns: string,
      _pod: string,
      _container: string,
      command: string | string[],
      stdout: Writable | null,
      stderr: Writable | null,
      stdin: Readable | null,
      _tty: boolean,
      status?: (s: V1Status) => void,
    ) {
      if (connectError) return Promise.reject(connectError);
      const socket = new FakeSocket();
      setTimeout(
        () =>
          onSession({
            command: command as string[],
            stdout: stdout!,
            stderr: stderr!,
            stdin,
            status: status!,
            socket,
          }),
        0,
      );
      return Promise.resolve(socket as never);
    },
  };
}

const opts = { deadlineMs: 2000, maxOutputBytes: 1024 };

test("runExec settles on the status message and closes the socket", async () => {
  let socket: FakeSocket | undefined;
  const r = await runExec(
    fakeClient((s) => {
      socket = s.socket;
      s.stdout.write("hello");
      s.stderr.write("warn");
      setTimeout(() => s.status({ status: "Success" }), 5);
    }),
    "ns",
    "pod",
    "c",
    ["true"],
    opts,
  );
  assert.equal(r.code, 0);
  assert.equal(r.stdout.toString(), "hello");
  assert.equal(r.stderr.toString(), "warn");
  assert.equal(r.deadlineExceeded, false);
  assert.equal(socket?.closed, true);
});

test("runExec maps non-zero exit statuses", async () => {
  const r = await runExec(
    fakeClient((s) =>
      s.status({
        status: "Failure",
        reason: "NonZeroExitCode",
        details: { causes: [{ reason: "ExitCode", message: "7" }] },
      }),
    ),
    "ns",
    "pod",
    "c",
    ["false"],
    opts,
  );
  assert.equal(r.code, 7);
});

test("runExec streams stdin without ending it", async () => {
  const input = Buffer.alloc(3 * 1024 * 1024, 7);
  let received = 0;
  let ended = false;
  await runExec(
    fakeClient((s) => {
      s.stdin!.on("data", (b: Buffer) => {
        received += b.length;
        if (received === input.length) s.status({ status: "Success" });
      });
      s.stdin!.on("end", () => (ended = true));
    }),
    "ns",
    "pod",
    "c",
    ["cat"],
    { ...opts, stdin: input },
  );
  assert.equal(received, input.length);
  assert.equal(ended, false);
});

test("runExec truncates output at the cap", async () => {
  const r = await runExec(
    fakeClient((s) => {
      s.stdout.write(Buffer.alloc(4096, 1));
      s.status({ status: "Success" });
    }),
    "ns",
    "pod",
    "c",
    ["yes"],
    opts,
  );
  assert.equal(r.stdout.length, 1024);
  assert.equal(r.truncated, true);
});

test("runExec resolves with code 124 at the deadline", async () => {
  let socket: FakeSocket | undefined;
  const r = await runExec(
    fakeClient((s) => (socket = s.socket)),
    "ns",
    "pod",
    "c",
    ["sleep"],
    { ...opts, deadlineMs: 50 },
  );
  assert.equal(r.code, 124);
  assert.equal(r.deadlineExceeded, true);
  assert.equal(socket?.closed, true);
});

test("runExec rejects when the socket closes without a status", async () => {
  await assert.rejects(
    runExec(
      fakeClient((s) => s.socket.emit("close")),
      "ns",
      "pod",
      "c",
      ["x"],
      opts,
    ),
    /closed without a status/,
  );
});

test("runExec wraps non-Error socket and connect failures", async () => {
  await assert.rejects(
    runExec(
      fakeClient((s) => s.socket.emit("error", { message: "boom", error: new Error("ECONNRESET") })),
      "ns",
      "pod",
      "c",
      ["x"],
      opts,
    ),
    (e: unknown) => e instanceof Error && /ECONNRESET/.test(e.message),
  );
  await assert.rejects(
    runExec(
      fakeClient(() => {}, { message: "403 Forbidden" }),
      "ns",
      "pod",
      "c",
      ["x"],
      opts,
    ),
    (e: unknown) => e instanceof Error && /403 Forbidden/.test(e.message),
  );
});

test("runExec surfaces exec failures that are not exit codes", async () => {
  await assert.rejects(
    runExec(
      fakeClient((s) => s.status({ status: "Failure", message: 'container "c" not found' })),
      "ns",
      "pod",
      "c",
      ["x"],
      opts,
    ),
    /not found/,
  );
});
