/** Run the built desktop app on a virtual display when there is no Linux display. */
export function desktopCommand(suite) {
  const script = `tests/desktop/${suite}.spec.mjs`;
  const display = process.platform !== 'linux' || !!process.env.DISPLAY;
  return display ? ['node', [script]] : ['xvfb-run', ['-a', 'node', script]];
}
