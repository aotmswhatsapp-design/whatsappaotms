import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

/**
 * Filters for the queue. All optional: the shell's first call sends nothing and
 * gets the newest threads.
 *
 * `assignee` is a user id, `me`, or `unassigned` — the three choices the list's
 * dropdown offers.
 */
export class ListConversationsDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn(["OPEN", "PENDING", "CLOSED"])
  status?: "OPEN" | "PENDING" | "CLOSED";

  /** One stage, when the queue is being read as a lead list. */
  @IsOptional()
  @IsIn(["UNKNOWN", "INTERESTED", "NOT_INTERESTED"])
  interest?: "UNKNOWN" | "INTERESTED" | "NOT_INTERESTED";

  /**
   * The menu's fourth stage, "Follow-up": a stage the row does not store,
   * because it is the pair of an interested lead and the task still owed on
   * it. A filter of its own keeps the three-value `interest` contract intact.
   */
  @IsOptional()
  @IsIn(["open"])
  followUp?: "open";

  @IsOptional()
  @IsString()
  @MaxLength(64)
  assignee?: string;

  /**
   * One number's threads, when the workspace has more than one. Absent means
   * every number, which is the only answer a single-number workspace needs.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  accountId?: string;

  /**
   * How many to read at once. Bounded because the queue is read as pages: past
   * a hundred, one page is more rows than a phone will ever scroll through in
   * one go, and every row costs its own follow-up lookup.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  take?: number;

  /**
   * Where the previous page stopped, handed back untouched from its
   * `nextCursor`. Absent reads the newest page, which is what the shell's first
   * call asks for and what the poll asks for on every beat.
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
