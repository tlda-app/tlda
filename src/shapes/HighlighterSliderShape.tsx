/**
 * CrossDot — ghost dot shared by PenToolWheel.
 *
 * The former HighlighterSlider edge-zone (`hl-zone-enabled`) was retired;
 * HighlighterSlider stays exported as a no-op for any legacy reference.
 */
export function CrossDot({
  size,
  opacity,
  fill,
  ring,
  maskUrl,
  iconColor,
  blend,
}: {
  size: number
  opacity: number
  fill: string
  ring: string | null
  maskUrl: string
  iconColor: string
  blend: 'overlay' | 'normal'
}) {
  return <div style={{
    position: 'relative',
    width: size, height: size,
    borderRadius: '50%',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    boxSizing: 'border-box',
    transition: 'all 0.08s',
    opacity,
    background: fill,
    boxShadow: ring ? `inset 0 0 0 1.5px ${ring}` : 'none',
  }}>
    <span style={{
      display: 'block',
      width: size * 0.7, height: size * 0.7,
      WebkitMaskImage: `url("${maskUrl}")`,
      maskImage: `url("${maskUrl}")`,
      WebkitMaskSize: '100%', maskSize: '100%',
      WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
      WebkitMaskPosition: 'center', maskPosition: 'center',
      backgroundColor: iconColor,
      mixBlendMode: blend,
      opacity: blend === 'normal' ? 1 : 0.8,
    }} />
  </div>
}

export function HighlighterSlider() {
  return null
}
