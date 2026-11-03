/**
 * A project-metadata refusal is a response, not a rejected fetch: a completed
 * book item answers ordinary Archive, Unarchive and star with 409 and a reason.
 * Turn any non-OK answer into an error carrying the server's own reason.
 */
export async function requireProjectUpdate(response: Response): Promise<void> {
  if (response.ok) return
  const reason = await response.json().then(body => typeof body?.error === 'string' ? body.error : null, () => null)
  throw new Error(reason || `project update failed (HTTP ${response.status})`)
}
