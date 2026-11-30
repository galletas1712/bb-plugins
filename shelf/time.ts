export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "Tue 9:00 AM" for this week, "Dec 24, 9:00 AM" beyond it. */
export function formatReturn(at: number, now: number): string {
  const options: Intl.DateTimeFormatOptions =
    at - now < 6 * 24 * 60 * 60 * 1000
      ? { weekday: "short", hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  return new Intl.DateTimeFormat(undefined, options).format(at);
}
