import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const grant = (overrides: Record<string, unknown>) => ({
  id: "grant_a",
  resets_left: 1,
  usable_now: true,
  ...overrides,
});

const writeLogin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    path.join(directory, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"oauth-token"}}',
  );
  const accountConfigPath = path.join(directory, ".claude.json");
  yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');
  return { configDir: directory, accountConfigPath };
});

const respond = (status: number, body: unknown) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))),
  );

describe("claudeResetCreditsToContract", () => {
  it("offers each kind of reset by its own grant", () => {
    const credits = ClaudeResetCredits.claudeResetCreditsToContract(
      {
        eligible: true,
        next_grant_id: "weekly_a",
        grants: [
          grant({ id: "weekly_a", clears: ["seven_day"], ends_at: "2026-12-10T22:00:00Z" }),
          grant({
            id: "fable_a",
            clears: ["seven_day_overage_included"],
            gives_back_weekly: true,
            ends_at: "2027-03-09T07:59:00Z",
          }),
          grant({ id: "fable_b", gives_back_weekly: true, type: "weekly" }),
          grant({ id: "session_a", type: "session" }),
          grant({ id: "spent", clears: ["seven_day"], resets_left: 0 }),
        ],
      },
      NOW,
    );
    expect(
      credits?.options?.map(({ creditId, label, availableCount }) => [
        creditId,
        label,
        availableCount,
      ]),
    ).toEqual([
      ["session_a", "5-hour reset", 1],
      ["weekly_a", "Weekly reset", 1],
      ["fable_a", "Fable reset", 2],
    ]);
    expect(credits).toMatchObject({ availableCount: 4, nextCreditId: "weekly_a" });
  });
});

effectIt.layer(NodeServices.layer)("readClaudeResetCredits", (it) => {
  it.effect("reads the grants with the CLI's request", () =>
    Effect.gen(function* () {
      const { configDir } = yield* writeLogin;
      const client = HttpClient.make((request) => {
        expect(request.method).toBe("GET");
        if (request.url.endsWith("/org-1/prepaid/credits"))
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ amount: 175 })),
          );
        expect(request.url).toBe("https://api.anthropic.com/api/oauth/usage");
        expect(UrlParams.toString(request.urlParams)).toBe("cedar_ember=1&skip_spend=1");
        expect(request.headers.authorization).toBe("Bearer oauth-token");
        expect(request.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
        expect(request.headers["user-agent"]).toBe("claude-cli/2.1.0 (external, cli)");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] },
            }),
          ),
        );
      });
      const credits = yield* ClaudeResetCredits.readClaudeCredits(
        configDir,
        "2.1.0",
        undefined,
        "org-1",
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(credits).toMatchObject({
        resetCredits: { availableCount: 1, nextCreditId: "grant_a" },
        prepaidCredits: [{ remaining: 1.75 }],
      });
    }),
  );
});

const ClaimBody = Schema.fromJsonString(
  Schema.Struct({ program: Schema.String, grant_id: Schema.String, request_id: Schema.String }),
);
const decodeClaimBody = Schema.decodeEffect(ClaimBody);

const consume = (client: HttpClient.HttpClient, ids = { grantId: "grant_a", requestId: "r-1" }) =>
  Effect.gen(function* () {
    const login = yield* writeLogin;
    return yield* ClaudeResetCredits.consumeClaudeResetCredit({
      ...login,
      version: "2.1.0",
      ...ids,
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.result,
    );
  });

effectIt.layer(NodeServices.layer)("consumeClaudeResetCredit", (it) => {
  it.effect("claims the grant for the organization", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          expect(request.method).toBe("POST");
          expect(request.url).toBe(
            "https://api.anthropic.com/api/organizations/org-1/reset_rate_limits",
          );
          expect(request.headers.authorization).toBe("Bearer oauth-token");
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          expect(yield* decodeClaimBody(body)).toEqual({
            program: "cedar_ember",
            grant_id: "grant_a",
            request_id: "r-1",
          });
          return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
        }).pipe(Effect.orDie),
      );
      expect(yield* consume(client)).toMatchObject({ _tag: "Success", success: "reset" });
    }),
  );

  it.effect("maps each answer to an outcome or a failure", () =>
    Effect.gen(function* () {
      for (const [result, outcome] of [
        ["not_limited", "nothingToReset"],
        ["already_used", "alreadyRedeemed"],
        ["ineligible", "noCredit"],
      ] as const) {
        expect(yield* consume(respond(200, { result }))).toMatchObject({ success: outcome });
      }
      for (const client of [
        respond(200, { result: "cooldown" }),
        respond(429, {}),
        respond(401, {}),
      ]) {
        const result = yield* consume(client);
        expect(result).toMatchObject({ _tag: "Failure" });
        if (result._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(result.failure)).toBe(true);
        }
      }
      for (const client of [respond(500, {}), respond(200, { result: "unavailable" })]) {
        const unanswered = yield* consume(client);
        expect(unanswered).toMatchObject({ _tag: "Failure" });
        if (unanswered._tag === "Failure") {
          expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(unanswered.failure)).toBe(
            false,
          );
        }
      }
    }),
  );
});

effectIt.layer(NodeServices.layer)("reset credit failures", (it) => {
  it.effect("say what went wrong without the login or the account", () =>
    Effect.gen(function* () {
      const offline = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new TypeError("fetch failed for org-1", {
                cause: Object.assign(new Error("connect org-1"), { code: "ECONNREFUSED" }),
              }),
            }),
          }),
        ),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const login = yield* writeLogin;
      const badLogin = ClaudeResetCredits.consumeClaudeResetCredit({
        ...login,
        version: "2.1.0",
        grantId: "grant_a",
        requestId: "r-1",
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HttpClient.HttpClient, offline),
        Effect.result,
      );
      yield* fs.writeFileString(
        path.join(login.configDir, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":["oauth-token"]}}',
      );
      for (const [attempt, message] of [
        [consume(respond(500, { org: "org-1" })), "Claude could not redeem the reset (HTTP 500)."],
        [
          consume(respond(200, { result: "org-1" })),
          "Claude could not redeem the reset (SchemaError).",
        ],
        [consume(offline), "Claude could not redeem the reset (ECONNREFUSED)."],
        [badLogin, "Claude could not read its login (SchemaError)."],
      ] as const) {
        const result = yield* attempt;
        if (result._tag !== "Failure") return expect(result._tag).toBe("Failure");
        expect(result.failure.message).toBe(message);
        const everything = NodeUtil.inspect(result.failure, { depth: Infinity, showHidden: true });
        expect(everything).not.toMatch(/oauth-token|org-1/);
      }
    }),
  );
});

describe("prepaid credits", () => {
  it("converts cents once and rejects unknown or empty balances", () => {
    expect(ClaudeResetCredits.decodePrepaidCredits({ amount: 1234, currency: "usd" })).toEqual([
      { id: "prepaid", label: "Prepaid credits", unit: "usd", remaining: 12.34 },
    ]);
    for (const invalid of [
      null,
      { amount: "1234" },
      { amount: -1 },
      { amount: 12, currency: "EUR" },
      { amount: 0, currency: "USD" },
    ]) {
      expect(ClaudeResetCredits.decodePrepaidCredits(invalid)).toEqual([]);
    }
  });
});

effectIt.layer(NodeServices.layer)("setup-token credits", (it) => {
  it.effect(
    "uses the instance login for reads and redemption despite a different saved login",
    () =>
      Effect.gen(function* () {
        const login = yield* writeLogin;
        const setup = { token: "setup-test", organization: "instance-org" };
        const client = HttpClient.make((request) => {
          expect(request.headers.authorization).toBe("Bearer setup-test");
          if (request.method === "POST") {
            expect(request.url).toMatch(/\/instance-org\/reset_rate_limits$/);
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ result: "reset" })),
            );
          }
          const data = request.url.endsWith("/usage")
            ? { cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] } }
            : { amount: 225 };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(data)));
        });
        const credits = yield* ClaudeResetCredits.readClaudeCredits(
          login.configDir,
          "2.1.0",
          setup.token,
          setup.organization,
        ).pipe(Effect.provideService(HttpClient.HttpClient, client));
        expect(credits).toMatchObject({
          resetCredits: { nextCreditId: "grant_a" },
          prepaidCredits: [{ remaining: 2.25 }],
        });
        expect(
          yield* ClaudeResetCredits.consumeClaudeResetCredit({
            ...login,
            setup,
            version: "2.1.0",
            grantId: "grant_a",
            requestId: "req",
          }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
        ).toBe("reset");
      }),
  );
  it.effect("recovers both weekly windows when setup tokens lack SDK profile scope", () =>
    Effect.gen(function* () {
      const credits = yield* ClaudeResetCredits.readClaudeCredits(
        ".",
        "2.1.0",
        "setup-test",
        undefined,
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          respond(200, {
            seven_day: { utilization: 41 },
            limits: [
              { kind: "weekly_scoped", percent: 23, scope: { model: { display_name: "Fable" } } },
            ],
          }),
        ),
      );
      expect(credits.windows).toMatchObject([
        { kind: "weekly", id: "seven_day", usedPercent: 41 },
        { kind: "weekly", id: "seven_day_fable", label: "Fable", usedPercent: 23 },
      ]);
    }),
  );

  it.effect("reports no credit error for a setup token without a readable organization", () =>
    Effect.gen(function* () {
      const credits = yield* ClaudeResetCredits.readClaudeCredits(
        ".",
        "2.1.0",
        "setup-test",
        undefined,
      ).pipe(Effect.provideService(HttpClient.HttpClient, respond(403, {})));
      expect(credits).toEqual({ windows: [] });
    }),
  );

  it.effect("shares one read between close checks and keeps it through a rate limit", () =>
    Effect.gen(function* () {
      const reading = yield* ClaudeResetCredits.makeResetReading;
      let reads = 0;
      let status = 200;
      const client = HttpClient.make((request) => {
        const usage = request.url.endsWith("/usage");
        if (usage) reads++;
        const data = usage
          ? { cedar_ember: { eligible: true, next_grant_id: "grant_a", grants: [grant({})] } }
          : { amount: 125 };
        // Claude sends a zero Retry-After although an immediate retry is limited again.
        const init = usage && status === 429 ? { status, headers: { "retry-after": "0" } } : {};
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(data, init)));
      });
      const probe = ClaudeResetCredits.readClaudeCredits(
        ".",
        "2.1.0",
        "setup-test",
        "instance-org",
        reading,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      const good = {
        resetCredits: { nextCreditId: "grant_a" },
        prepaidCredits: [{ remaining: 1.25 }],
      };
      expect(yield* probe).toMatchObject(good);
      expect(yield* probe).toMatchObject(good);
      expect(reads).toBe(1);

      status = 429;
      yield* TestClock.adjust("5 minutes");
      const limited = yield* probe;
      expect(limited).toMatchObject(good);
      expect(limited).not.toHaveProperty("creditStatus");
      yield* TestClock.adjust("30 seconds");
      yield* probe;
      expect(reads).toBe(2);

      yield* ClaudeResetCredits.forgetResetReading(reading);
      const forgotten = yield* probe;
      expect(forgotten).toHaveProperty("creditStatus");
      expect(forgotten).not.toHaveProperty("resetCredits");
      expect(reads).toBe(2);

      status = 200;
      yield* TestClock.adjust("1 minute");
      expect(yield* probe).toMatchObject(good);
      expect(reads).toBe(3);
    }),
  );

  it.effect("keeps concurrent checks and a redemption from storing an outdated reading", () =>
    Effect.gen(function* () {
      const reading = yield* ClaudeResetCredits.makeResetReading;
      const started = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      let reads = 0;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (!request.url.endsWith("/usage"))
            return HttpClientResponse.fromWeb(request, Response.json({ amount: 125 }));
          reads++;
          if (reads > 1)
            return HttpClientResponse.fromWeb(request, Response.json({}, { status: 429 }));
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(answer);
          const cedar_ember = { eligible: true, next_grant_id: "grant_a", grants: [grant({})] };
          return HttpClientResponse.fromWeb(request, Response.json({ cedar_ember }));
        }),
      );
      const probe = ClaudeResetCredits.readClaudeCredits(
        ".",
        "2.1.0",
        "setup-test",
        "instance-org",
        reading,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      const first = yield* Effect.forkChild(probe);
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(probe);
      yield* Effect.yieldNow;
      const forget = yield* Effect.forkChild(ClaudeResetCredits.forgetResetReading(reading));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(answer, undefined);
      const good = { resetCredits: { nextCreditId: "grant_a" } };
      expect(yield* Fiber.join(first)).toMatchObject(good);
      expect(yield* Fiber.join(second)).toMatchObject(good);
      expect(reads).toBe(1);

      yield* Fiber.join(forget);
      expect(yield* probe).not.toHaveProperty("resetCredits");
      expect(reads).toBe(2);
    }),
  );

  it.effect("reports denied access without exposing the error body", () =>
    Effect.gen(function* () {
      const credits = yield* ClaudeResetCredits.readClaudeCredits(
        ".",
        "2.1.0",
        "setup-test",
        "instance-org",
      ).pipe(Effect.provideService(HttpClient.HttpClient, respond(403, { message: "private" })));
      expect(credits).toMatchObject({
        creditStatus: {
          unavailable: { message: "Claude denied reset credit access for this sign-in." },
        },
      });
    }),
  );
});
