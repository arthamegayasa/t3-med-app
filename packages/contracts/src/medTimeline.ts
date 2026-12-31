import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { isNonBlank } from "./baseSchemas.ts";
import { EnvironmentAuthenticatedAuth, EnvironmentInternalError } from "./environmentHttp.ts";
import { EnvironmentScopeRequiredError } from "./environmentConnectHttp.ts";

export const MedTimelineDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((day) =>
    Option.exists(
      DateTime.make(`${day}T00:00:00.000Z`),
      (parsed) => DateTime.formatIsoDateUtc(parsed) === day,
    ),
  ),
);

const type = Schema.Literals(["follow_up", "lab", "imaging", "procedure", "other"]);
const title = Schema.String.check(isNonBlank);
const atTime = Schema.NullOr(Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)));
const reminderDays = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const MedTimelineCreate = Schema.Struct({
  requestId: Schema.String.check(Schema.isUUID()),
  patientVersion: Schema.String.check(isNonBlank),
  title,
  type,
  due: MedTimelineDate,
  atTime: Schema.optionalKey(atTime),
  reminderDays: Schema.optionalKey(reminderDays),
});
export type MedTimelineCreate = typeof MedTimelineCreate.Type;

export const MedTimelineUpdate = Schema.Struct({
  patientId: Schema.String.check(isNonBlank),
  patientVersion: Schema.String.check(isNonBlank),
  reviewVersion: Schema.String.check(isNonBlank),
  title: Schema.optionalKey(title),
  due: Schema.optionalKey(MedTimelineDate),
  atTime: Schema.optionalKey(atTime),
  reminderDays: Schema.optionalKey(reminderDays),
  status: Schema.optionalKey(Schema.Literals(["done", "cancelled", "open"])),
  doneOn: Schema.optionalKey(MedTimelineDate),
});
export type MedTimelineUpdate = typeof MedTimelineUpdate.Type;

export const MedTimelinePlan = Schema.Struct({
  id: Schema.String,
  reviewVersion: Schema.String,
  patientId: Schema.String,
  patientVersion: Schema.String,
  patientName: Schema.String,
  patientUrn: Schema.NullOr(Schema.String),
  noteId: Schema.String,
  title: Schema.String,
  type,
  due: MedTimelineDate,
  atTime,
  reminderDays,
  status: Schema.Literals(["planned", "done", "cancelled"]),
  doneOn: Schema.NullOr(MedTimelineDate),
  updatedAt: Schema.String,
});
export type MedTimelinePlan = typeof MedTimelinePlan.Type;

export const MedTimelinePatient = Schema.Struct({
  patientId: Schema.String,
  patientVersion: Schema.String,
  plans: Schema.Array(MedTimelinePlan),
  attachments: Schema.Array(
    Schema.Struct({ noteId: Schema.String, count: Schema.Int, reportFiles: Schema.Int }),
  ),
  chats: Schema.Array(Schema.Struct({ threadId: Schema.String, linkedAt: Schema.String })),
});
export type MedTimelinePatient = typeof MedTimelinePatient.Type;

export const MedTimelineDay = Schema.Struct({
  review: Schema.Array(
    Schema.Struct({
      noteId: Schema.String,
      title: Schema.String,
      patientId: Schema.NullOr(Schema.String),
      patientName: Schema.NullOr(Schema.String),
      patientUrn: Schema.NullOr(Schema.String),
      draftLabs: Schema.Int,
      draftPlans: Schema.Int,
    }),
  ),
  plans: Schema.Array(
    Schema.Struct({
      ...MedTimelinePlan.fields,
      status: Schema.Literal("planned"),
      timing: Schema.Literals(["reminder", "due", "overdue"]),
    }),
  ),
});
export type MedTimelineDay = typeof MedTimelineDay.Type;

export class MedTimelineConflictError extends Schema.TaggedError<MedTimelineConflictError>()(
  "MedTimelineConflictError",
  {},
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return "This request was already saved or the record changed. Refresh before trying again.";
  }
}

export class MedTimelineInvalidError extends Schema.TaggedError<MedTimelineInvalidError>()(
  "MedTimelineInvalidError",
  {},
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return "Check the plan details, calendar date, time and reminder interval.";
  }
}

const headers = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
});
const readErrors = [EnvironmentScopeRequiredError, EnvironmentInternalError] as const;
const writeErrors = [...readErrors, MedTimelineConflictError, MedTimelineInvalidError] as const;
const patientParams = { patientId: Schema.String.check(isNonBlank) };

export class MedTimelineHttpApi extends HttpApiGroup.make("timeline")
  .add(
    HttpApiEndpoint.get("day", "/api/med/timeline/day/:day", {
      headers,
      params: { day: Schema.String },
      success: MedTimelineDay,
      error: [...readErrors, MedTimelineInvalidError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("patient", "/api/med/timeline/patients/:patientId", {
      headers,
      params: patientParams,
      success: MedTimelinePatient,
      error: [...readErrors, MedTimelineConflictError],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/med/timeline/patients/:patientId/plans", {
      headers,
      params: patientParams,
      payload: MedTimelineCreate,
      success: MedTimelinePlan,
      error: writeErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.patch("update", "/api/med/timeline/plans/:planId", {
      headers,
      params: { planId: Schema.String.check(isNonBlank) },
      payload: MedTimelineUpdate,
      success: MedTimelinePlan,
      error: writeErrors,
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}
