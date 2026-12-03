import { zValidator } from "@hono/zod-validator";
import type { Context, ValidationTargets } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ZodType } from "zod";
import { RentalError, type RentalErrorCode } from "./rentals";
import type { Staff } from "./shops";

export type Env = { Variables: { now: Date; staff: Staff } };

export const ID = "{[0-9]{1,9}}";

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function validate<Target extends keyof ValidationTargets, Schema extends ZodType>(target: Target, schema: Schema) {
  return zValidator(target, schema, (result, c) => {
    if (!result.success) return c.json(errorBody("invalid_request", result.error.issues[0].message), 400);
  });
}

const STATUS_BY_CODE: Record<RentalErrorCode, 404 | 409 | 422 | 502> = {
  not_found: 404,
  already_returned: 409,
  already_decided: 409,
  wrong_shop: 422,
  invalid_due_date: 422,
  unknown_customer: 422,
  unknown_tool: 422,
  no_email: 422,
  send_failed: 502,
};

export function onError(error: Error, c: Context) {
  if (error instanceof RentalError) return c.json(errorBody(error.code, error.message), STATUS_BY_CODE[error.code]);
  if (error instanceof HTTPException && error.status === 400) {
    return c.json(errorBody("invalid_request", "The request body must be JSON."), 400);
  }
  console.error(error);
  return c.json(errorBody("internal_error", "Something went wrong."), 500);
}
