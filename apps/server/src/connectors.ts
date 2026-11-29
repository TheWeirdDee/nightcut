import { ConnectorNotConfiguredError, listConnections, type GatewayConnection } from "../../../packages/gateway/src/discovery.ts";
import { createAssemblyAiClient, type AssemblyAiClient } from "../../../packages/gateway/src/assemblyai.ts";
import { createOllamaClient, type OllamaClient } from "../../../packages/gateway/src/ollama.ts";
import type { NightcutConfig } from "./config.ts";

/**
 * Connector resolution.
 *
 * Primary transport for both providers is the Sprites gateway: it injects the
 * provider credential, so the Sprite holds no provider token. AssemblyAI also
 * has a direct fallback with the owner's key, used only when no `assemblyai`
 * connector is authorized for this Sprite (recorded in the connection status so
 * the UI never claims a gateway call that did not happen).
 */

export type ConnectorStatus = {
  provider: "ollama" | "assemblyai";
  transport: "gateway" | "direct" | "none";
  connectionId: string | null;
  baseUrl: string | null;
  detail: string;
};

export type ConnectorSet = {
  discovery: { ok: boolean; connections: number; error: string | null };
  ollama: { client: OllamaClient | null; status: ConnectorStatus };
  assemblyai: { client: AssemblyAiClient | null; status: ConnectorStatus };
};

export const resolveConnectors = async (config: NightcutConfig): Promise<ConnectorSet> => {
  let connections: GatewayConnection[] = [];
  let discoveryError: string | null = null;
  try {
    connections = await listConnections();
  } catch (error) {
    discoveryError =
      error instanceof ConnectorNotConfiguredError
        ? error.message
        : error instanceof Error
          ? `${error.message}${statusSuffix(error)}`
          : String(error);
  }

  const ollamaConnection = connections.find((connection) => connection.provider === "ollama") ?? null;
  const assemblyConnection = connections.find((connection) => connection.provider === "assemblyai") ?? null;

  const ollamaStatus: ConnectorStatus = ollamaConnection
    ? {
        provider: "ollama",
        transport: "gateway",
        connectionId: ollamaConnection.id,
        baseUrl: ollamaConnection.gatewayBaseUrl,
        detail: `Gateway connection ${ollamaConnection.id}`,
      }
    : {
        provider: "ollama",
        transport: "none",
        connectionId: null,
        baseUrl: null,
        detail:
          discoveryError ??
          "No authorized Ollama connector is visible from this Sprite. Add it in the Fly.io Sprites connector dashboard.",
      };

  const assemblyStatus: ConnectorStatus = assemblyConnection
    ? {
        provider: "assemblyai",
        transport: "gateway",
        connectionId: assemblyConnection.id,
        baseUrl: assemblyConnection.gatewayBaseUrl,
        detail: `Gateway connection ${assemblyConnection.id}`,
      }
    : config.assemblyAiKey
      ? {
          provider: "assemblyai",
          transport: "direct",
          connectionId: null,
          baseUrl: null,
          detail:
            "No authorized AssemblyAI connector for this Sprite. Using the owner-supplied key directly against the documented AssemblyAI API.",
        }
      : {
          provider: "assemblyai",
          transport: "none",
          connectionId: null,
          baseUrl: null,
          detail:
            discoveryError ??
            "No authorized AssemblyAI connector and no owner key. Narration QC cannot run.",
        };

  return {
    discovery: { ok: discoveryError === null, connections: connections.length, error: discoveryError },
    ollama: {
      client: ollamaConnection ? createOllamaClient({ baseUrl: ollamaConnection.gatewayBaseUrl }) : null,
      status: ollamaStatus,
    },
    assemblyai: {
      client: assemblyConnection
        ? createAssemblyAiClient({ baseUrl: assemblyConnection.gatewayBaseUrl })
        : config.assemblyAiKey
          ? createAssemblyAiClient({ apiKey: config.assemblyAiKey })
          : null,
      status: assemblyStatus,
    },
  };
};

const statusSuffix = (error: Error): string => {
  const status = (error as { status?: number | null }).status;
  return typeof status === "number" ? ` (HTTP ${status})` : "";
};
