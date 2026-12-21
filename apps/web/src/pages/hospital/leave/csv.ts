import { encodeCsv } from "../../../lib/csv";
import type { LeaveCalendar } from "./calendar";

export function approvedLeaveCsv({ bands }: LeaveCalendar) {
  return encodeCsv([
    ["Grade", "Doctor (Corp ID)", "Leave type", "From", "To"],
    ...bands.flatMap((band, index) =>
      band.lanes.flatMap((lane) =>
        lane.map((item) => [
          band.misc ? `${bands[index - 1]?.title ?? ""} / Misc` : band.title,
          item.doctor,
          item.type,
          item.from,
          item.to,
        ]),
      ),
    ),
  ]);
}
