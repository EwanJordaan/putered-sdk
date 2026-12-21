import { z } from "zod";
import { PuteredError } from "../errors.js";
import { environmentVariablesSchema } from "../outbound-policy.js";
import { canonical } from "../tool-definition.js";
import { Environment } from "./environment.js";
import { inputContract } from "./input-contract.js";
import { Transport } from "./transport.js";

export { PuteredError, ERROR_CODES } from "../errors.js";
export { CommandError } from "./command-output.js";
export { CommandHandle } from "./commands.js";
export * from "./files.js";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const name = z.string().trim().min(1).max(100);
const settings = z.strictObject({
  compute: z.union([
    z.enum(["auto", "nano", "small", "medium", "large", "xlarge"]),
    z.strictObject({ vcpu: z.number().min(0.1).max(16), memoryMiB: z.int().min(64).max(16384) }),
  ]).optional(),
  backend: z.enum(["auto", "celld", "native"]).optional(),
  isolation: z.enum(["trusted", "sandbox"]).optional(),
  env: environmentVariablesSchema.optional(),
  timeoutMs: z.int().min(1).max(300000).optional(),
});
const create = settings.extend({ name: name.optional() });
const record = z.object({ engine: z.literal("celld-ts"), id, name: name.optional(), settings,
  status: z.enum(["active", "stopped"]) });
export type CellSettings = z.input<typeof settings>;
export type CellOptions = z.input<typeof create>;
type Request = { signal?: AbortSignal };

/** Persistent cell client for the experiment/celld-ts server. */
export class Putered {
  readonly #transport: Transport;
  readonly #defaults: CellSettings;
  constructor({ apiKey = process.env.PUTERED_API_KEY, defaults = {}, fetch: fetcher = fetch }:
    { apiKey?: string; defaults?: CellSettings; fetch?: typeof fetch } = {}) {
    if (typeof apiKey !== "string" || apiKey.length < 32) throw new PuteredError("A valid Putered API key is required.", "INVALID_INPUT");
    this.#defaults = inputContract(settings, defaults);
    this.#transport = new Transport(apiKey, fetcher);
  }
  async create(options: CellOptions = {}, { signal }: Request = {}) {
    const { name, ...overrides } = inputContract(create, options);
    const selected = { ...this.#defaults, ...overrides };
    if (selected.backend === "celld" && selected.isolation === "sandbox")
      throw new PuteredError("Sandbox isolation requires the native backend.", "INVALID_INPUT");
    const response = await this.#transport.request("/environments", "POST", record, {
      engine: "celld-ts", ...(name ? { name } : {}), settings: selected,
    }, signal);
    for (const key of Object.keys(selected) as (keyof CellSettings)[]) {
      if (selected[key] !== undefined && canonical(selected[key]) !== canonical(response.settings[key] ?? null))
        throw new PuteredError(`Server did not preserve ${key}.`, "PROTOCOL_ERROR");
    }
    if (name && response.name !== name) throw new PuteredError("Environment name mismatch.", "PROTOCOL_ERROR");
    return new Cell(this.#transport, response);
  }
  async connect(environmentId: string, { signal }: Request = {}) {
    const key = inputContract(id, environmentId);
    const response = await this.#transport.request(`/environments/${key}`, "GET", record.extend({ id: z.literal(key) }), undefined, signal);
    return new Cell(this.#transport, response);
  }
}

export class Cell {
  readonly #record: z.output<typeof record>;
  readonly #transport: Transport;
  readonly id: string;
  readonly files: Environment["files"];
  readonly exec: Environment["exec"];
  readonly run: Environment["run"];
  readonly getCommand: Environment["getCommand"];
  readonly delete: Environment["delete"];
  constructor(transport: Transport, info: z.output<typeof record>) {
    this.#record = info;
    this.#transport = transport;
    this.id = info.id;
    const env = new Environment(transport, { id: info.id, tools: [], settings: {} });
    this.files = env.files;
    this.exec = env.exec.bind(env);
    this.run = env.run.bind(env);
    this.getCommand = env.getCommand.bind(env);
    this.delete = env.delete.bind(env);
  }
  get name() { return this.#record.name; }
  get settings() { return structuredClone(this.#record.settings); }
  get status() { return this.#record.status; }
  private async transition(action: "stop" | "resume", { signal }: Request) {
    const schema = record.extend({ id: z.literal(this.id), status: z.literal(action === "stop" ? "stopped" : "active") });
    const response = await this.#transport.request(`/environments/${this.id}/${action}`, "POST", schema, {}, signal);
    this.#record.status = response.status;
    return this;
  }
  stop(options: Request = {}) { return this.transition("stop", options); }
  resume(options: Request = {}) { return this.transition("resume", options); }
}
