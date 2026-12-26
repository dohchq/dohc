let dayOffset = Number.NaN;
let dayDate: Intl.DateTimeFormat;
export const formatDay = (ms: number | Date) => {
  const offset = new Date().getTimezoneOffset();
  if (offset !== dayOffset) {
    dayOffset = offset;
    dayDate = new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }
  return dayDate.format(ms);
};
