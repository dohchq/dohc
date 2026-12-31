/** Also covers an iPad requesting the desktop site. A narrow desktop window
 * should still get the right installer. */
export function isHandheld() {
  type Browser = Navigator & { userAgentData?: { mobile?: boolean; platform?: string } };
  const hints = (navigator as Browser).userAgentData;
  const device = `${hints?.platform} ${navigator.platform} ${navigator.userAgent}`;
  return (
    hints?.mobile === true ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(device) ||
    (/Macintosh|MacIntel|Mac OS/i.test(device) && navigator.maxTouchPoints > 1)
  );
}
