export function composerMicAppearance(recording: boolean) {
  return {
    slashed: !recording,
    ariaPressed: recording,
    label: recording ? 'Stop dictation' : 'Start dictation',
  }
}
