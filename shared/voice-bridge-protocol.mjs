/**
 * What the Deepgram bridge and the browser voice client expect of each other.
 *
 * The bridge reports this number in `status: connected`. The browser compares it with
 * the number it was built against. Because the bridge imports this module, the module
 * sits in the bridge's import closure, so a deploy that bumps the number also
 * restarts a bridge that would otherwise be kept running across an app deploy.
 *
 * Bump it whenever the client starts depending on new bridge behaviour.
 *   1  the protocol as of 2026-11-10: speech epochs, epoch_ready / epoch_loss /
 *      epoch_error, timed_audio with recording word clocks.
 *   2  the bridge redials its own upstream after a connect failure, a Deepgram error
 *      or an audio-queue failure; the client no longer sends `start` to recover.
 */
export const VOICE_BRIDGE_PROTOCOL = 2
