/**
 * The words every channel's connection screen speaks.
 *
 * They live here, not in `whatsapp.service.ts`, because the Instagram channel
 * is specified to mirror the WhatsApp one. Two declarations of four strings is
 * exactly how two screens drift apart until "live" means different things in
 * each.
 */

/** Where the connection stands. `details` means nothing is stored yet. */
export type ConnectionStage = "details" | "webhook" | "live" | "error";

/** The four signals the sidebar dot reads. `pending` is the amber one. */
export type ConnectionState = "none" | "pending" | "live" | "error";