import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsString,
  MaxLength,
} from "class-validator";

import { MAX_NUMBERS, type ReplyMode } from "../reply.mode";

/**
 * The whole setting in one request, because it is one decision: who may be
 * answered. A partial patch would let a form save a mode whose list it never
 * sent, which is the one state the screen exists to prevent.
 */
export class UpdateReplyModeDto {
  @IsIn(["TEST", "LIVE"], {
    message: "Pick TEST to answer only listed numbers, or LIVE to answer everyone.",
  })
  mode!: ReplyMode;

  /**
   * As typed: punctuation and spacing are stripped before the row is written.
   * Required rather than optional so switching to LIVE sends `[]` explicitly
   * and cannot leave yesterday's test list behind by omission.
   */
  @IsArray()
  @ArrayMaxSize(MAX_NUMBERS, {
    message: `A testing list holds at most ${MAX_NUMBERS} numbers.`,
  })
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  allowedNumbers!: string[];
}
