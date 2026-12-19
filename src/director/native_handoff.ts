/** Public, deterministic spawn name binds a one-use handoff to its target and worker. */
export async function nativeTaskName(
  handoff: string,
  repository: string,
  number: number,
  skill: string,
  model: string,
  effort?: string,
): Promise<string> {
  const value = JSON.stringify([
    handoff,
    repository.toLowerCase(),
    number,
    skill,
    model,
    effort ?? null,
  ]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "director_" +
    Array.from(new Uint8Array(hash).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0"))
      .join("");
}
