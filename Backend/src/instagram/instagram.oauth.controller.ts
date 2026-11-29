import { Controller, Get, Query, Res } from "@nestjs/common";
import type { Response } from "express";

import { InstagramService } from "./instagram.service";

/**
 * The one public route the connect flow owns.
 *
 * Meta's redirect arrives with no bearer token and no session cookie, so this
 * controller carries no guard: the signed `state` is the authorisation. It also
 * answers with a redirect rather than JSON — a reviewer clicking through a
 * consent screen must land on the app, never on an API error page.
 */
@Controller("v1/instagram")
export class InstagramOAuthController {
  constructor(private readonly instagram: InstagramService) {}

  /** The browser lands here with no session; the signed state is the authorisation. */
  @Get("callback")
  async callback(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.instagram.callback(query);

    res.redirect(302, target);
  }
}