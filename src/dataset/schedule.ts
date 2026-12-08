// EUDAMED regenerates the bulk extract between 06:00 and 06:35 CET and publishes it from 07:00
// Brussels time (developer guide, section 3). "Each day" for this server starts at that boundary.
const zone = 'Europe/Brussels';
const publicationHour = 7;

function brusselsDate(instant: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { year: part('year'), month: part('month'), day: part('day') };
}

function offsetMs(instant: number) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
    .formatToParts(instant)
    .find((p) => p.type === 'timeZoneName')!.value;
  const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
  return (match[1] === '-' ? -minutes : minutes) * 60 * 1000;
}

/** 07:00 Brussels on the given Brussels calendar date, as an instant. */
function publicationOn(date: { year: number; month: number; day: number }) {
  const wallClock = Date.UTC(date.year, date.month - 1, date.day, publicationHour);
  // No daylight-saving transition happens near 07:00 local time, so one correction suffices.
  return wallClock - offsetMs(wallClock);
}

/** The most recent daily publication boundary at or before `now`. */
export function latestPublication(now: Date): Date {
  const today = publicationOn(brusselsDate(now.getTime()));
  if (today <= now.getTime()) return new Date(today);
  // The previous calendar day, not 24 hours earlier: a day can be 23 or 25 hours long.
  const date = brusselsDate(now.getTime());
  const previous = new Date(Date.UTC(date.year, date.month - 1, date.day - 1));
  return new Date(
    publicationOn({
      year: previous.getUTCFullYear(),
      month: previous.getUTCMonth() + 1,
      day: previous.getUTCDate(),
    }),
  );
}
