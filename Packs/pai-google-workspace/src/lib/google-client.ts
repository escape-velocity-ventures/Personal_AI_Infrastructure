import { getValidAccessToken } from "../auth/token-manager";
import { attachmentDisposition, encodeBody, messageHeaders, type SendAs, replySubject, replyReferences, type ReplyOptions, type AddressOptions } from "./mime";
export type { ReplyOptions, AddressOptions } from "./mime";
import type { Filter } from "./filters";
export type { Filter, FilterSpec } from "./filters";
import { buildEventRequest, requireSender, type EventSpec } from "./calendar-event";
export type { EventSpec, Notify } from "./calendar-event";

// The fields of a created event that callers report back.
export interface CreatedEvent {
  id: string;
  htmlLink?: string;
  hangoutLink?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email: string; responseStatus?: string }[];
}
import { getMimeType } from "./mime-types";
import { contentRequest, driveErrorMessage } from "./drive-content";

const RATE_LIMIT_WINDOW = 100 * 1000; // 100 seconds
const MAX_REQUESTS = 100;

let requestTimestamps: number[] = [];

async function waitForRateLimit(): Promise<void> {
  const now = Date.now();
  requestTimestamps = requestTimestamps.filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW
  );

  if (requestTimestamps.length >= MAX_REQUESTS) {
    const oldestRequest = requestTimestamps[0];
    const waitTime = RATE_LIMIT_WINDOW - (now - oldestRequest);
    await new Promise((resolve) => setTimeout(resolve, waitTime));
  }

  requestTimestamps.push(Date.now());
}

export interface GoogleApiOptions {
  method?: string;
  body?: unknown;
  params?: Record<string, string | number | boolean | undefined>;
  account?: string; // Account email for multi-account support
}

export async function googleApi<T>(
  endpoint: string,
  options: GoogleApiOptions = {}
): Promise<T> {
  await waitForRateLimit();

  const accessToken = await getValidAccessToken(options.account);
  const { method = "GET", body, params } = options;

  let url = endpoint;
  if (!url.startsWith("https://")) {
    url = `https://www.googleapis.com${endpoint}`;
  }

  if (params) {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        searchParams.set(key, String(value));
      }
    }
    const paramStr = searchParams.toString();
    if (paramStr) {
      url += (url.includes("?") ? "&" : "?") + paramStr;
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };

  if (body) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google API error (${response.status}): ${errorText}`);
  }

  // Handle empty responses (e.g., DELETE requests)
  const text = await response.text();
  if (!text) {
    return {} as T;
  }

  return JSON.parse(text) as T;
}

// Helper to create account-scoped API functions
function withAccount(account?: string) {
  return {
    gmail: createGmailHelpers(account),
    calendar: createCalendarHelpers(account),
    drive: createDriveHelpers(account),
    docs: createDocsHelpers(account),
  };
}

// Gmail API helpers
function createGmailHelpers(account?: string) {
  return {
    async search(query: string, maxResults = 10) {
      interface MessagesResponse {
        messages?: { id: string; threadId: string }[];
      }
      const result = await googleApi<MessagesResponse>("/gmail/v1/users/me/messages", {
        params: { q: query, maxResults },
        account,
      });
      return result.messages || [];
    },

    async getMessage(id: string) {
      interface Message {
        id: string;
        threadId: string;
        labelIds: string[];
        snippet: string;
        payload: {
          headers: { name: string; value: string }[];
          body?: { data?: string };
          parts?: { mimeType: string; body?: { data?: string } }[];
        };
      }
      return googleApi<Message>(`/gmail/v1/users/me/messages/${id}`, {
        params: { format: "full" },
        account,
      });
    },

    async send(to: string | string[], subject: string, body: string, reply?: ReplyOptions, addr?: AddressOptions) {
      const email = [
        ...messageHeaders(to, subject, addr, reply),
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        encodeBody(body),
      ].join("\r\n");

      const encoded = Buffer.from(email).toString("base64url");

      interface SendResponse {
        id: string;
        threadId: string;
        labelIds: string[];
      }
      return googleApi<SendResponse>("/gmail/v1/users/me/messages/send", {
        method: "POST",
        body: reply?.threadId ? { raw: encoded, threadId: reply.threadId } : { raw: encoded },
        account,
      });
    },

    async sendWithAttachment(
      to: string | string[],
      subject: string,
      body: string,
      attachments: { filename: string; content: Buffer }[],
      reply?: ReplyOptions,
      addr?: AddressOptions
    ) {
      const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;

      const parts: string[] = [
        ...messageHeaders(to, subject, addr, reply),
        `MIME-Version: 1.0`,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        encodeBody(body),
      ];

      for (const attachment of attachments) {
        const mimeType = getMimeType(attachment.filename);
        const base64Content = attachment.content.toString("base64");

        parts.push(
          `--${boundary}`,
          `Content-Type: ${mimeType}`,
          attachmentDisposition(attachment.filename),
          "Content-Transfer-Encoding: base64",
          "",
          base64Content
        );
      }

      parts.push(`--${boundary}--`);

      const email = parts.join("\r\n");
      const encoded = Buffer.from(email).toString("base64url");

      interface SendResponse {
        id: string;
        threadId: string;
        labelIds: string[];
      }
      return googleApi<SendResponse>("/gmail/v1/users/me/messages/send", {
        method: "POST",
        body: reply?.threadId ? { raw: encoded, threadId: reply.threadId } : { raw: encoded },
        account,
      });
    },

    // Threading for a reply to messageId, plus the default "Re:" subject.
    // Shared by the CLI and the MCP tool so they can't drift apart.
    async replyTo(messageId: string): Promise<{ reply: ReplyOptions; subject: string }> {
      const original = await this.getMessage(messageId);
      const header = (name: string) =>
        original.payload.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
      const messageIdHeader = header("Message-ID");
      if (!messageIdHeader) {
        throw new Error(`Message ${messageId} has no Message-ID header; cannot thread a reply.`);
      }
      return {
        reply: {
          threadId: original.threadId,
          inReplyTo: messageIdHeader,
          references: replyReferences(header("References"), messageIdHeader),
        },
        subject: replySubject(header("Subject")),
      };
    },

    async listLabels() {
      interface LabelsResponse {
        labels: { id: string; name: string; type: string }[];
      }
      const result = await googleApi<LabelsResponse>("/gmail/v1/users/me/labels", { account });
      return result.labels;
    },

    // Send-as identities: the primary address plus any aliases. Readable with
    // gmail.modify; used to validate a requested From before sending.
    async listSendAs(): Promise<SendAs[]> {
      const result = await googleApi<{ sendAs?: SendAs[] }>("/gmail/v1/users/me/settings/sendAs", { account });
      return result.sendAs ?? [];
    },

    // Filters (users.settings.filters). Creating or deleting one needs the
    // gmail.settings.basic scope; listing works with gmail.modify too.
    async listFilters(): Promise<Filter[]> {
      const result = await googleApi<{ filter?: Filter[] }>("/gmail/v1/users/me/settings/filters", { account });
      return result.filter ?? [];
    },

    async createFilter(filter: Filter): Promise<Filter> {
      return googleApi<Filter>("/gmail/v1/users/me/settings/filters", {
        method: "POST",
        body: { criteria: filter.criteria, action: filter.action },
        account,
      });
    },

    async deleteFilter(id: string): Promise<void> {
      await googleApi<unknown>(`/gmail/v1/users/me/settings/filters/${encodeURIComponent(id)}`, {
        method: "DELETE",
        account,
      });
    },
  };
}

// Calendar API helpers
function createCalendarHelpers(account?: string) {
  return {
    async listEvents(calendarId = "primary", days = 7) {
      const timeMin = new Date().toISOString();
      const timeMax = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

      interface EventsResponse {
        items: {
          id: string;
          summary: string;
          start: { dateTime?: string; date?: string };
          end: { dateTime?: string; date?: string };
          location?: string;
          description?: string;
        }[];
      }
      const result = await googleApi<EventsResponse>(
        `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          params: {
            timeMin,
            timeMax,
            singleEvents: true,
            orderBy: "startTime",
            maxResults: 50,
          },
          account,
        }
      );
      return result.items || [];
    },

    async getEvent(eventId: string, calendarId = "primary") {
      return googleApi(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, {
        account,
      });
    },

    async createEvent(
      summary: string,
      start: string,
      end: string,
      options: Omit<EventSpec, "summary" | "start" | "end"> & { calendarId?: string } = {}
    ) {
      const { calendarId = "primary", ...rest } = options;
      requireSender(rest.notify, account);
      const { body, params } = buildEventRequest({ summary, start, end, ...rest });
      return googleApi<CreatedEvent>(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
        method: "POST",
        body,
        params,
        account,
      });
    },

    async freeBusy(start: string, end: string, calendarIds = ["primary"]) {
      interface FreeBusyResponse {
        calendars: Record<string, { busy: { start: string; end: string }[] }>;
      }
      return googleApi<FreeBusyResponse>("/calendar/v3/freeBusy", {
        method: "POST",
        body: {
          timeMin: start,
          timeMax: end,
          items: calendarIds.map((id) => ({ id })),
        },
        account,
      });
    },
  };
}

// Drive API helpers
function createDriveHelpers(account?: string) {
  return {
    async listFiles(folderId?: string, maxResults = 20) {
      let query = "trashed = false";
      if (folderId) {
        query += ` and '${folderId}' in parents`;
      }

      interface FilesResponse {
        files: {
          id: string;
          name: string;
          mimeType: string;
          modifiedTime: string;
          size?: string;
        }[];
      }
      const result = await googleApi<FilesResponse>("/drive/v3/files", {
        params: {
          q: query,
          pageSize: maxResults,
          fields: "files(id,name,mimeType,modifiedTime,size)",
          orderBy: "modifiedTime desc",
        },
        account,
      });
      return result.files || [];
    },

    async search(query: string, maxResults = 20) {
      interface FilesResponse {
        files: {
          id: string;
          name: string;
          mimeType: string;
          modifiedTime: string;
        }[];
      }
      const result = await googleApi<FilesResponse>("/drive/v3/files", {
        params: {
          q: `fullText contains '${query.replace(/'/g, "\\'")}' and trashed = false`,
          pageSize: maxResults,
          fields: "files(id,name,mimeType,modifiedTime)",
        },
        account,
      });
      return result.files || [];
    },

    async getFile(fileId: string) {
      return googleApi(`/drive/v3/files/${fileId}`, {
        params: { fields: "id,name,mimeType,modifiedTime,size,webViewLink" },
        account,
      });
    },

    async readContent(fileId: string) {
      // Google-native files (Docs, Sheets, Slides) can't be downloaded with
      // alt=media; contentRequest() routes them to the export endpoint.
      const meta = await googleApi<{ mimeType: string }>(`/drive/v3/files/${encodeURIComponent(fileId)}`, {
        params: { fields: "mimeType" },
        account,
      });
      const req = contentRequest(fileId, meta.mimeType);
      if (req.kind === "unsupported") {
        throw new Error(`Failed to read file: ${req.reason}`);
      }

      await waitForRateLimit();
      const accessToken = await getValidAccessToken(account);
      const response = await fetch(req.url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!response.ok) {
        throw new Error(`Failed to read file: ${driveErrorMessage(response.status, await response.text())}`);
      }

      return response.text();
    },
  };
}

// Google Docs API helpers
function createDocsHelpers(account?: string) {
  return {
    /**
     * Get a Google Doc's content (returns structured document JSON)
     */
    async getDocument(documentId: string) {
      interface GoogleDoc {
        documentId: string;
        title: string;
        body: {
          content: DocContent[];
        };
        revisionId: string;
      }
      interface DocContent {
        paragraph?: {
          elements: ParagraphElement[];
          paragraphStyle?: { namedStyleType?: string };
        };
        table?: unknown;
        sectionBreak?: unknown;
        tableOfContents?: unknown;
      }
      interface ParagraphElement {
        textRun?: { content: string; textStyle?: unknown };
        inlineObjectElement?: unknown;
      }
      return googleApi<GoogleDoc>(`https://docs.googleapis.com/v1/documents/${documentId}`, {
        account,
      });
    },

    /**
     * Read a Google Doc as plain text
     */
    async readAsText(documentId: string): Promise<string> {
      const doc = await this.getDocument(documentId);
      const lines: string[] = [];

      for (const content of doc.body.content) {
        if (content.paragraph) {
          let paragraphText = "";
          for (const element of content.paragraph.elements) {
            if (element.textRun?.content) {
              paragraphText += element.textRun.content;
            }
          }
          // Remove trailing newline from paragraph (we'll handle formatting ourselves)
          lines.push(paragraphText.replace(/\n$/, ""));
        }
      }

      return lines.join("\n");
    },

    /**
     * Append text to the end of a Google Doc
     */
    async append(documentId: string, text: string): Promise<void> {
      // First get the document to find the end index
      const doc = await this.getDocument(documentId);

      // Find the end index (last content element's endIndex - 1 because of final newline)
      let endIndex = 1;
      for (const content of doc.body.content) {
        if (content.paragraph) {
          for (const element of content.paragraph.elements) {
            if (element.textRun?.content) {
              endIndex += element.textRun.content.length;
            }
          }
        }
      }

      // Append text at the end (endIndex - 1 because Docs reserves last index for doc end marker)
      await googleApi(`https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`, {
        method: "POST",
        body: {
          requests: [
            {
              insertText: {
                location: { index: endIndex - 1 },
                text: "\n" + text,
              },
            },
          ],
        },
        account,
      });
    },

    /**
     * Replace all content in a Google Doc with new text
     */
    async replaceContent(documentId: string, newContent: string): Promise<void> {
      // Get document to find content range
      const doc = await this.getDocument(documentId);

      // Calculate the total content length
      let endIndex = 1;
      for (const content of doc.body.content) {
        if (content.paragraph) {
          for (const element of content.paragraph.elements) {
            if (element.textRun?.content) {
              endIndex += element.textRun.content.length;
            }
          }
        }
      }

      const requests: unknown[] = [];

      // Delete existing content (if any exists beyond the initial newline)
      if (endIndex > 1) {
        requests.push({
          deleteContentRange: {
            range: {
              startIndex: 1,
              endIndex: endIndex,
            },
          },
        });
      }

      // Insert new content
      requests.push({
        insertText: {
          location: { index: 1 },
          text: newContent,
        },
      });

      await googleApi(`https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`, {
        method: "POST",
        body: { requests },
        account,
      });
    },

    /**
     * Find and replace text in a Google Doc
     */
    async findAndReplace(
      documentId: string,
      find: string,
      replace: string,
      matchCase = false
    ): Promise<{ occurrencesChanged: number }> {
      interface BatchUpdateResponse {
        replies: { replaceAllText?: { occurrencesChanged: number } }[];
      }
      const result = await googleApi<BatchUpdateResponse>(
        `https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`,
        {
          method: "POST",
          body: {
            requests: [
              {
                replaceAllText: {
                  containsText: {
                    text: find,
                    matchCase,
                  },
                  replaceText: replace,
                },
              },
            ],
          },
          account,
        }
      );

      return {
        occurrencesChanged: result.replies[0]?.replaceAllText?.occurrencesChanged || 0,
      };
    },

    /**
     * Insert text at a specific position in the document
     */
    async insertAt(documentId: string, index: number, text: string): Promise<void> {
      await googleApi(`https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`, {
        method: "POST",
        body: {
          requests: [
            {
              insertText: {
                location: { index },
                text,
              },
            },
          ],
        },
        account,
      });
    },
  };
}

// Default helpers (use default account)
export const gmail = createGmailHelpers();
export const calendar = createCalendarHelpers();
export const drive = createDriveHelpers();
export const docs = createDocsHelpers();

// Factory for account-specific helpers
export function forAccount(account: string) {
  return withAccount(account);
}
