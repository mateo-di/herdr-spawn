const colors = {
  blue: "#60a5fa", green: "#4ade80", cyan: "#22d3ee", purple: "#c084fc",
  pink: "#f472b6", yellow: "#facc15", red: "#f87171",
};

export function badge(session, request) {
  if (!session?.id || session.parentID) return null;
  const lane = session.metadata?.herdrSpawn;
  if (lane) {
    if (typeof session.title !== "string" || !session.title.trim()) return null;
    if (!["unit", "driver", "orchestrator"].includes(lane.role) ||
        typeof lane.color !== "string" || !Object.hasOwn(colors, lane.color)) return null;
    return { text: `${lane.role === "unit" ? "·" : "↳"} ${session.title}`, color: colors[lane.color] };
  }
  if (request?.sessionId !== session.id || request.color !== "orange" || typeof request.name !== "string" ||
      !/^coord-[A-Za-z0-9._-]+$/.test(request.name) || typeof request.done !== "boolean") return null;
  return { text: `◈ ${request.name}`, color: "#ff9500" };
}
