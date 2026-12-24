import net from "node:net";

/** A network cable that can be pulled: forwards to a local server until cut or frozen. */
export async function cable(target: string) {
  const to = new URL(target);
  const sockets = new Set<net.Socket>();
  let mode: "up" | "cut" | "frozen" = "up";
  const server = net.createServer((client) => {
    if (mode === "cut") return void client.destroy();
    const upstream = net.connect(Number(to.port), to.hostname);
    for (const [a, b] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(a);
      a.on("error", () => {});
      a.on("close", () => { sockets.delete(a); b.destroy(); });
      a.pipe(b);
      if (mode === "frozen") a.pause();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(target);
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.href,
    cut() { mode = "cut"; for (const s of sockets) s.destroy(); },
    freeze() { mode = "frozen"; for (const s of sockets) s.pause(); },
    restore() { mode = "up"; for (const s of sockets) s.resume(); },
    close() { for (const s of sockets) s.destroy(); server.close(); },
  };
}
