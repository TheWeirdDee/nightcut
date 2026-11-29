import {
  GatewayError,
  asRecord,
  gatewayRequest,
  stringOrNull,
  type FetchLike,
} from "./http.ts";

/**
 * Connector discovery.
 *
 * Sprites expose their authorized connectors at GET /v1/gateway/list from inside
 * a running Sprite. Each entry's `gateway_base_url` already includes the
 * connection ID, so the orchestrator never hardcodes one.
 */

export const SPRITES_GATEWAY_ORIGIN = "https://api.sprites.dev";

export type GatewayConnection = {
  id: string;
  provider: string;
  displayName: string;
  description: string;
  gatewayBaseUrl: string;
  raw: unknown;
};

export type ListConnectionsOptions = {
  origin?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

export class ConnectorNotConfiguredError extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(
      `No authorized "${provider}" connector is visible from this Sprite. ` +
        "Add the connector in the Sprites dashboard and grant this Sprite access " +
        "(allow all sprites, a name prefix, or labels).",
    );
    this.name = "ConnectorNotConfiguredError";
    this.provider = provider;
  }
}

export async function listConnections(options: ListConnectionsOptions = {}): Promise<GatewayConnection[]> {
  const connections = await gatewayRequest(
    {
      provider: "sprites",
      baseUrl: options.origin ?? SPRITES_GATEWAY_ORIGIN,
      path: "/v1/gateway/list",
      method: "GET",
      timeoutMs: options.timeoutMs ?? 30_000,
    },
    (json) => {
      const record = asRecord(json);
      if (!Array.isArray(record?.connections)) {
        throw new GatewayError({
          message: "Gateway list response has no connections array.",
          provider: "sprites",
          path: "/v1/gateway/list",
          status: 200,
          bodyText: JSON.stringify(json).slice(0, 4000),
        });
      }
      return record.connections;
    },
    options.fetchImpl,
  );

  return connections.map((entry) => {
    const record = asRecord(entry);
    const id = stringOrNull(record?.id);
    const provider = stringOrNull(record?.provider);
    const gatewayBaseUrl = stringOrNull(record?.gateway_base_url);
    if (id === null || provider === null || gatewayBaseUrl === null) {
      throw new GatewayError({
        message: "A gateway connection entry is missing id, provider or gateway_base_url.",
        provider: "sprites",
        path: "/v1/gateway/list",
        status: 200,
        bodyText: JSON.stringify(entry).slice(0, 4000),
      });
    }
    return {
      id,
      provider,
      displayName: stringOrNull(record?.display_name) ?? provider,
      description: stringOrNull(record?.description) ?? "",
      gatewayBaseUrl,
      raw: entry,
    };
  });
}

export async function requireConnection(
  provider: string,
  options: ListConnectionsOptions = {},
): Promise<GatewayConnection> {
  const connections = await listConnections(options);
  const match = connections.find((connection) => connection.provider === provider);
  if (!match) throw new ConnectorNotConfiguredError(provider);
  return match;
}
