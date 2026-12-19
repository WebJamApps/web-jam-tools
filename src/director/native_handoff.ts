/** Public, deterministic spawn name binds a one-use handoff to its target and worker. */
export async function nativeTaskName(
  handoff: string,
  repository: string,
  number: number,
  skill: string,
  model: string,
  effort?: string,
  promptDigest?: string,
): Promise<string> {
  if (promptDigest !== undefined && !/^[0-9a-f]{64}$/i.test(promptDigest)) {
    throw new Error("Invalid prepared prompt digest");
  }
  const fields: (string | number | null)[] = [
    handoff,
    repository.toLowerCase(),
    number,
    skill,
    model,
    effort ?? null,
  ];
  if (promptDigest !== undefined) fields.push(promptDigest);
  const value = JSON.stringify(fields);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "director_" +
    Array.from(new Uint8Array(hash).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0"))
      .join("");
}
