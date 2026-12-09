import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { RegistryStore } from "./projects";
import type { SqlLike } from "./store";

/**
 * A single instance that remembers which buckets exist and which projects group them.
 * Not on the ingest path; read queries touch it only to resolve a project.
 */
export class Registry extends DurableObject<Env> {
  private readonly store: RegistryStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new RegistryStore(ctx.storage.sql as unknown as SqlLike);
  }

  async add(name: string) {
    this.store.addBucket(name, Date.now());
  }

  async remove(name: string) {
    this.store.removeBucket(name, Date.now());
  }

  async list() {
    return this.store.listBuckets();
  }

  async putProject(name: string, buckets: string[]) {
    return this.store.putProject(name, buckets, Date.now());
  }

  async getProject(name: string) {
    return this.store.getProject(name);
  }

  async listProjects() {
    return this.store.listProjects();
  }

  async deleteProject(name: string) {
    return this.store.deleteProject(name);
  }

  async createProjectKey(k: { project: string; id: string; hash: string; prefix: string; label: string | null; origins: string[] | null; max: number }) {
    return this.store.createKey({ ...k, now: Date.now() });
  }

  async listProjectKeys(project: string) {
    return this.store.listKeys(project);
  }

  async deleteProjectKey(project: string, id: string) {
    return this.store.deleteKey(project, id);
  }

  async useProjectKey(project: string, hash: string) {
    return this.store.useKey(project, hash, Date.now());
  }
}
