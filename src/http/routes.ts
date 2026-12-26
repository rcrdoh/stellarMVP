import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { type Env, env } from "../config/env.js";
import {
	agentCheckoutRequestSchema,
	agentSearchQuerySchema,
} from "../domain/agent.js";
import { shoppingConversationTurnSchema } from "../domain/agents/contracts.js";
import { errorCodes } from "../domain/error-codes.js";
import { AppError, NotFoundError } from "../domain/errors.js";
import { createItemSchema } from "../domain/items.js";
import { CatalogSearchRequestSchema } from "../schemas/catalog.schema.js";
import { AgentChatRequestSchema } from "../schemas/intent.schema.js";
import { ProductRankingRequestSchema } from "../schemas/ranking.schema.js";
import type { AgentAuthService } from "../services/agent-auth.js";
import { AGENT_SCOPES } from "../services/agent-auth.js";
import type { AgentCheckoutService } from "../services/agent-checkout.js";
import type { AgentSearchService } from "../services/agent-search.js";
import type { CatalogSearchService } from "../services/agents/catalog-search.js";
import type { DiscoveryAgentService } from "../services/agents/discovery-agent.js";
import type { ProductHandoffService } from "../services/agents/product-handoff.js";
import type { AgentShoppingConversationService } from "../services/agents/shopping-conversation.js";
import type { ItemService } from "../services/item-service.js";
import type { PaymentRuntime } from "../services/payment-runtime.js";
import { readFrontendAsset } from "./frontend.js";
import type { AppIntegrations } from "./server.js";

declare const Bun: {
	file(path: URL | string): {
		json(): Promise<unknown>;
	};
};

const openApiSpecUrl = new URL("../../specs/openapi.json", import.meta.url);

export type AgentRoutes = Readonly<{
	auth: AgentAuthService;
	search: AgentSearchService;
	checkout: AgentCheckoutService;
	/**
	 * Optional shopping conversation. Present only when the runtime can compose
	 * the Shopping Agent; the route stays unregistered otherwise. It is a lazy
	 * factory so the provider graph boots on first conversation, not at startup.
	 */
	shopping?: () => Promise<AgentShoppingConversationService>;
	/**
	 * Optional Discovery Agent. Present only when the runtime can compose the
	 * free-text intent extractor; the `/v1/agent/chat` route stays unregistered
	 * otherwise. Lazy so the LLM client is built on first message.
	 */
	chat?: () => DiscoveryAgentService;
	/**
	 * Optional vector catalog search (Module 6). Present only when the runtime can
	 * compose the Qdrant catalog engine; the `/v1/agent/catalog/search` route
	 * stays unregistered otherwise.
	 */
	catalog?: CatalogSearchService;
	/**
	 * Optional product ranking handoff (Module 7). Present only when the runtime
	 * can compose the ranking engine; the `/v1/agent/products/rank` route stays
	 * unregistered otherwise.
	 */
	ranking?: () => ProductHandoffService;
	/**
	 * Optional payment firewall (Module 8). When provided, the
	 * `/v1/agent/checkout` route additionally verifies the service token's
	 * `checkout:execute` scope and reserves the amount against its lifetime
	 * spend cap before delegating to the checkout service (Audit H2).
	 */
	firewall?: PaymentFirewall;
}>;

/**
 * Spend-scope enforcement hook for the checkout route. Implemented by the
 * Payment Agent service so transport code depends on a narrow contract.
 */
export type PaymentFirewall = Readonly<{
	authorize(input: { token: string; amountAtomic: number }): Promise<void>;
}>;

type IntegrationStatus = "disabled" | "ready" | "degraded";

function optionalIntegrationStatus(
	enabled: boolean,
	ready: boolean,
): IntegrationStatus {
	if (!enabled) {
		return "disabled";
	}
	return ready ? "ready" : "degraded";
}

function serviceTokenFromHeader(request: FastifyRequest): string | undefined {
	const header = request.headers.authorization;
	if (header === undefined || !header.startsWith("Bearer ")) {
		return undefined;
	}
	return header.slice("Bearer ".length);
}

function tokensMatch(actual: string, expected: string): boolean {
	const actualBuffer = Buffer.from(actual);
	const expectedBuffer = Buffer.from(expected);
	return (
		actualBuffer.length === expectedBuffer.length &&
		timingSafeEqual(actualBuffer, expectedBuffer)
	);
}

function requireServiceToken(request: FastifyRequest, runtimeEnv: Env): void {
	if (runtimeEnv.SERVICE_TOKEN.length === 0) {
		return;
	}
	const token = serviceTokenFromHeader(request);
	if (token === undefined) {
		throw new AppError(errorCodes.CREDENTIALS_MISSING);
	}
	if (!tokensMatch(token, runtimeEnv.SERVICE_TOKEN)) {
		throw new AppError(errorCodes.CREDENTIALS_INVALID_OR_EXPIRED);
	}
}

function requireAgentToken(request: FastifyRequest): string {
	const token = serviceTokenFromHeader(request);
	if (token === undefined || token.length === 0) {
		throw new AppError(errorCodes.CREDENTIALS_MISSING);
	}
	return token;
}

/**
 * Convert a decimal amount string ("19.99") into atomic units (1999). Assumes
 * two fractional digits, matching the checkout contract; callers validating via
 * `agentCheckoutRequestSchema` guarantee the numeric shape upstream.
 */
function decimalToAtomic(amount: string): number {
	const dot = amount.indexOf(".");
	const whole = dot === -1 ? amount : amount.slice(0, dot);
	const fraction = dot === -1 ? "" : amount.slice(dot + 1);
	const padded = `${fraction}00`.slice(0, 2);
	return Number.parseInt(whole, 10) * 100 + Number.parseInt(padded, 10);
}

export function registerRoutes(
	app: FastifyInstance,
	itemService: ItemService,
	runtimeEnv: Env = env,
	integrations?: AppIntegrations,
	agentRoutes?: AgentRoutes,
	payments?: PaymentRuntime,
): void {
	app.get("/", async (_request, reply) => reply.redirect("/docs"));

	app.get("/openapi.json", async () => Bun.file(openApiSpecUrl).json());

	const ucpAgentProfile = {
		ucp: {
			version: "2026-08-25",
			services: {},
			capabilities: {},
			payment_handlers: {},
		},
	};
	app.get("/.well-known/ucp", async () => ucpAgentProfile);
	app.get("/ucp/agent-profile.json", async () => ucpAgentProfile);

	app.get("/v1/health/live", async () => ({
		status: "ok",
		service: runtimeEnv.APP_NAME,
	}));

	app.get("/api/hello_api", async () => ({
		stellarNetworkConfigured: runtimeEnv.STELLAR_NETWORK.length > 0,
	}));

	app.get("/app", async (_request, reply) => {
		return reply
			.type("text/html; charset=utf-8")
			.send(await readFrontendAsset("html"));
	});

	app.get("/app.css", async (_request, reply) => {
		return reply
			.type("text/css; charset=utf-8")
			.send(await readFrontendAsset("css"));
	});

	app.get("/app.js", async (_request, reply) => {
		return reply
			.type("application/javascript; charset=utf-8")
			.send(await readFrontendAsset("javascript"));
	});

	const catalogIngestion =
		integrations?.catalogIngestion ?? integrations?.agent?.catalogIngestion;
	if (catalogIngestion !== undefined) {
		app.post("/v1/catalog/ingestions", async (request, reply) => {
			requireServiceToken(request, runtimeEnv);
			const job = catalogIngestion.start();
			return reply.code(202).send(job);
		});

		app.get("/v1/catalog/ingestions/:ingestionId", async (request) => {
			requireServiceToken(request, runtimeEnv);
			const { ingestionId } = request.params as { ingestionId: string };
			const job = catalogIngestion.get(ingestionId);
			if (job === undefined)
				throw new NotFoundError("catalog-ingestion", ingestionId);
			return job;
		});
	}

	app.get("/v1/health/ready", async () => {
		const storeReady = await itemService.isReady();
		const databaseReady =
			runtimeEnv.DATABASE_ENABLED && integrations
				? await integrations.database.isReady()
				: true;
		const bucketReady =
			runtimeEnv.BUCKET_ENABLED && integrations
				? await integrations.bucket.isReady()
				: true;
		const cacheReady =
			runtimeEnv.CACHE_ENABLED && integrations
				? await integrations.cache.isReady()
				: true;
		const paymentsReady = runtimeEnv.PAYMENTS_ENABLED
			? ((await payments?.isReady()) ?? false)
			: true;
		const ready =
			storeReady && databaseReady && bucketReady && cacheReady && paymentsReady;

		return {
			status: ready ? "ok" : "degraded",
			service: runtimeEnv.APP_NAME,
			details: {
				environment: runtimeEnv.APP_ENV,
				storeReady,
				database: optionalIntegrationStatus(
					runtimeEnv.DATABASE_ENABLED,
					databaseReady,
				),
				bucket: optionalIntegrationStatus(
					runtimeEnv.BUCKET_ENABLED,
					bucketReady,
				),
				cache: optionalIntegrationStatus(runtimeEnv.CACHE_ENABLED, cacheReady),
				payments: optionalIntegrationStatus(
					runtimeEnv.PAYMENTS_ENABLED,
					paymentsReady,
				),
			},
		};
	});

	app.post("/v1/items", async (request, reply) => {
		requireServiceToken(request, runtimeEnv);
		const input = createItemSchema.parse(request.body);
		const item = await itemService.create(input);
		return reply.code(201).send(item);
	});

	app.get("/v1/items/:itemId", async (request) => {
		requireServiceToken(request, runtimeEnv);
		const params = request.params as { itemId: string };
		return itemService.get(params.itemId);
	});

	if (agentRoutes === undefined) {
		return;
	}

	app.post(
		"/v1/agent/search",
		{
			schema: {
				body: agentSearchQuerySchema,
			},
		},
		async (request) => {
			const token = requireAgentToken(request);
			await agentRoutes.auth.verifyAgentScope(token, AGENT_SCOPES.SEARCH);
			const query = agentSearchQuerySchema.parse(request.body);
			return agentRoutes.search.search(query);
		},
	);

	app.post(
		"/v1/agent/checkout",
		{
			schema: {
				body: agentCheckoutRequestSchema,
			},
		},
		async (request, reply) => {
			const token = requireAgentToken(request);
			const paymentTokenHeader = request.headers["x-402-payment-token"];
			const paymentToken = Array.isArray(paymentTokenHeader)
				? paymentTokenHeader[0]
				: paymentTokenHeader;
			const input = agentCheckoutRequestSchema.parse(request.body);
			if (agentRoutes.firewall !== undefined) {
				await agentRoutes.firewall.authorize({
					token,
					amountAtomic: decimalToAtomic(input.amount),
				});
			}
			const order = await agentRoutes.checkout.checkout({
				token,
				paymentToken,
				request: input,
			});
			return reply.code(201).send(order);
		},
	);

	if (agentRoutes.shopping !== undefined) {
		const resolveShopping = agentRoutes.shopping;
		app.post(
			"/v1/agent/shopping",
			{
				schema: {
					body: shoppingConversationTurnSchema,
				},
			},
			async (request) => {
				const token = requireAgentToken(request);
				await agentRoutes.auth.verifyAgentScope(token, AGENT_SCOPES.SHOPPING);
				const turn = shoppingConversationTurnSchema.parse(request.body);
				const shopping = await resolveShopping();
				return shopping.advance(turn);
			},
		);
	}

	if (agentRoutes.chat !== undefined) {
		const resolveChat = agentRoutes.chat;
		app.post(
			"/v1/agent/chat",
			{
				schema: {
					body: AgentChatRequestSchema,
				},
			},
			async (request) => {
				const token = requireAgentToken(request);
				await agentRoutes.auth.verifyAgentScope(token, AGENT_SCOPES.DISCOVERY);
				const body = AgentChatRequestSchema.parse(request.body);
				const discovery = resolveChat();
				const intent = await discovery.invoke(
					{ message: body.message },
					{ sessionId: body.sessionId },
				);
				return { status: "success", intent };
			},
		);
	}

	if (agentRoutes.catalog !== undefined) {
		app.post(
			"/v1/agent/catalog/search",
			{
				schema: {
					body: CatalogSearchRequestSchema,
				},
			},
			async (request) => {
				const token = requireAgentToken(request);
				await agentRoutes.auth.verifyAgentScope(token, AGENT_SCOPES.SEARCH);
				const body = CatalogSearchRequestSchema.parse(request.body);
				return agentRoutes.catalog?.search(body);
			},
		);
	}

	if (agentRoutes.ranking !== undefined) {
		const resolveRanking = agentRoutes.ranking;
		app.post(
			"/v1/agent/products/rank",
			{
				schema: {
					body: ProductRankingRequestSchema,
				},
			},
			async (request, reply) => {
				const token = requireAgentToken(request);
				await agentRoutes.auth.verifyAgentScope(token, AGENT_SCOPES.SEARCH);
				const body = ProductRankingRequestSchema.parse(request.body);
				const ranking = resolveRanking();
				const result = await ranking.rankAndPersist({
					sessionId: body.sessionId,
					query: body.query,
					topK: body.topK,
					products: body.products,
				});
				return reply.code(200).send({
					sessionId: result.sessionId,
					normalizedCurrency: result.normalizedCurrency,
					results: result.results,
					count: result.results.length,
					persisted: result.persisted,
				});
			},
		);
	}
}
