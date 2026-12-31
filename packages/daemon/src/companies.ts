import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import {
  ADOPT_FIRST,
  type AgentRecord,
  buildJoinRequest,
  buildOrgIndex,
  buildWelcome,
  type Clock,
  type CompanyDefinition,
  type CompanyKey,
  type CompanyModel,
  checkJoinRequest,
  companyBudgetDraft,
  companyModelRunner,
  createInvite,
  decodePairingCode,
  draftHire,
  draftMove,
  draftOffboarding,
  draftStatusChange,
  eligibility,
  emptyBudget,
  encodePairingCode,
  foundCompany,
  instantiateTemplate,
  type KeyDirectory,
  KnowledgeSearch,
  type Ledger,
  type LifecycleDraft,
  loadCompany,
  type ModelProvider,
  ModelProviderError,
  modelDenial,
  nextReviewer,
  type OfficeObservation,
  type OrgIndex,
  type OrgIndexEntry,
  Overseer,
  type OverseerInput,
  officeByRef,
  openCompany,
  openWelcome,
  orgSeedDrafts,
  overseerInputOf,
  overseerReport,
  type PlacementSubject,
  type PlacementView,
  Presence,
  type ProjectionRunner,
  parseModelRef,
  renderAgentFile,
  syncWith,
} from '@directorate/core';
import { Scheduler } from '@directorate/runtime';
import {
  type ActorRef,
  AGENT_ID_REGEX,
  type AgentDetail,
  type AgentMoveRequest,
  type AgentSummary,
  type Autonomy,
  BOARD_ADOPTION_SHOWN,
  type BoardAdoptionOffice,
  type BoardAdoptionResponse,
  type BoardAdoptionView,
  type BoardChangeResponse,
  type BoardView,
  type CompanyConfig,
  type CompanyDetail,
  type CompanySummary,
  canonicalJson,
  companyFilePathProblem,
  EVENT_TYPES,
  type EventDraft,
  type HireRequest,
  type InviteResponse,
  insertYamlKeys,
  type JoinCompanyRequest,
  type JoinResponse,
  knowledgeSettings,
  type MeshView,
  needsBoardSignature,
  type OffboardRequest,
  type OfficeAdvertisedPayload,
  type OfficeCapabilities,
  placementSettings,
  type RevokeOfficeRequest,
  type RevokeOfficeResponse,
  runtimeLimits,
  type SetModelRequest,
  type SignedEvent,
  SLUG_REGEX,
  slugify,
  splitFrontmatter,
  systemIdSource,
} from '@directorate/shared';
import { SqliteEventStore, SqliteTextIndex, SqliteVectorStore } from '@directorate/storage-sqlite';
import { approvalsWaiting } from './approvals.js';
import { officeCapabilities } from './capabilities.js';
import { conflictCounts } from './conflicts.js';
import { ApiError } from './errors.js';
import { FilesMirror } from './files-mirror.js';
import { actorIdentity, BOARD_IDENTITY, type GitIdentity, type GitVersioning } from './git.js';
import { Invites } from './invites.js';
import type { Logger } from './logger.js';
import { httpMeshPeer, MeshRequestError, requestToJoin } from './mesh-client.js';
import type { MeshCompany } from './mesh-server.js';
import { MeshPeers, type MeshRelay, MeshSync } from './mesh-sync.js';
import {
  createCompanyKey,
  type Office,
  readCompanyKey,
  removeCompanyKey,
  saveCompanyKey,
} from './office.js';
import { companyPaths } from './paths.js';
import { GitRelay, loadRelayMemory, saveRelayMemory } from './relay-git.js';
import { SearchEmbedder } from './search-embedder.js';
import { readTree, type TemplateLibrary } from './templates.js';
import { WikiMirror } from './wiki-mirror.js';

/** A company this daemon serves: its repo, its ledger replica and its projections. */
export interface HostedCompany {
  readonly id: string;
  readonly slug: string;
  readonly dir: string;
  readonly store: SqliteEventStore;
  readonly ledger: Ledger;
  readonly directory: KeyDirectory;
  readonly runner: ProjectionRunner<CompanyModel>;
  readonly unfollow: () => void;
  /** Wakes this office's agents (ADR-0023). */
  readonly scheduler: Scheduler;
  /** Searches the company's knowledge (ADR-0026); derived, in memory, rebuilt on open. */
  readonly search: KnowledgeSearch;
  /** Embeds the company's knowledge for semantic search, when it has an embedding model. */
  readonly embedder: SearchEmbedder;
  /** Mirrors pages into the repo's `wiki/` folder and records edits made there (ADR-0026). */
  readonly wiki: WikiMirror;
  /** Records the company's files in the ledger and writes the changes other offices make (ADR-0029). */
  readonly files: FilesMirror;
  /** The last definition that loaded; the company keeps running on it while its files are invalid. */
  definition: CompanyDefinition;
  /** Why the company's files do not load, while they do not. */
  definitionProblem: string | null;
  /** The company repo's current commit; null if it is not versioned or has no commits. */
  head: string | null;
  /**
   * When this office last synced with each other office, by office id (ADR-0029). A hint about
   * which offices are up to date, not a decision.
   */
  readonly lastSynced: Map<string, number>;
  /**
   * When the company's offices last heard from each other, as far as this office knows (ADR-0031):
   * a hint about which are away, kept in memory.
   */
  readonly presence: Presence;
  /** Whether nobody has heard from an office in the company's `placement.away_minutes`. */
  readonly isAway: (office: string) => boolean;
  /** The office's clock, for views that depend on the time, such as conflicts waiting. */
  readonly now: () => number;
  /** Reports offices that went away and moves their agents when nobody else does (ADR-0031). */
  readonly overseer: Overseer;
  /** The key that seals messages to the company's other offices; null if this office has none. */
  companyKey: CompanyKey | null;
  /** Syncs the company with its other offices; null without the company key. */
  sync: MeshSync | null;
  /** Why this office cannot act for the Board here now, or null if it can (ADR-0030). */
  readonly boardRefusal: () => string | null;
}

export interface CompanyServiceOptions {
  companiesDir: string;
  office: Office;
  clock: Clock;
  templates: TemplateLibrary;
  logger: Logger;
  /** Versions company repos with git (ADR-0006). Without it, files are written but not committed. */
  git?: GitVersioning | undefined;
  /** Serves every model agents use. */
  provider: ModelProvider;
  /** The provider ids `provider` serves, to refuse models nothing serves. */
  knownProviders?: () => readonly string[];
  /** Wake agents for messages and mentions; when false only the Board wakes them. Default true. */
  agents?: boolean | undefined;
  /** How often to sync with each office, in seconds (`mesh.sync_seconds`). Default 30. */
  syncSeconds?: number | undefined;
  /** The addresses in `mesh.peers`. */
  peers?: MeshPeers | undefined;
  /** Each company's git relay, by slug (`mesh.relays`, ADR-0034). */
  relays?: Readonly<Record<string, string>> | undefined;
  /** Bundles an office can drop from its ref on a relay before it compacts it (ADR-0035). */
  relayCompactAt?: number | undefined;
  /** What this office can do, as it advertises it (ADR-0031); just its providers by default. */
  capabilities?: () => OfficeCapabilities;
}

/** How often offices sync by default, in seconds (ADR-0029). */
export const SYNC_SECONDS = 30;

/** How often the Overseer looks at each company, besides after each sync round (ADR-0031). */
const OVERSEER_INTERVAL_MS = 60_000;

const STATE_DIRS = new Set(['.directorate', '.git']);
/** The files of the last definition that loaded, in the state folder. */
const DEFINITION_SNAPSHOT = 'definition.json';
const GITIGNORE = '# Runtime state: the ledger replica, caches and sandboxes.\n.directorate/\n';

export class CompanyService {
  readonly #options: CompanyServiceOptions;
  readonly #companies = new Map<string, HostedCompany>();
  readonly #creating = new Set<string>();
  /** Each company's writes to its files from the ledger, in order. */
  readonly #fileWrites = new Map<string, Promise<void>>();
  /** Where other offices reach this one, once the mesh listens (ADR-0029). */
  #meshAddresses: readonly string[] | null = null;
  #meshUrl: string | null = null;
  readonly #peers: MeshPeers;
  readonly #invites: Invites;
  /** Companies this office is joining, by id. */
  readonly #joining = new Set<string>();
  /** Companies the Overseer is looking at now, by slug. */
  readonly #overseeing = new Set<string>();
  #overseerTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: CompanyServiceOptions) {
    this.#options = options;
    this.#peers = options.peers ?? new MeshPeers([], { clock: options.clock });
    this.#invites = new Invites(options.clock);
  }

  /** Opens every company in the companies folder. Companies that fail to open are logged and skipped. */
  async openAll(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.#options.companiesDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const slug of names.sort()) {
      if (!SLUG_REGEX.test(slug)) continue;
      try {
        await this.#open(slug);
      } catch (error) {
        this.#options.logger.warn('Skipping company that could not be opened', {
          slug,
          error: (error as Error).message,
        });
      }
    }
  }

  list(): HostedCompany[] {
    return [...this.#companies.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  }

  /** The office's clock, which dates ledger entries and budget periods. */
  get clock(): Clock {
    return this.#options.clock;
  }

  /** This office's id: the office that writes the Board's entries. */
  get officeId(): string {
    return this.#options.office.keys.officeId;
  }

  get(slug: string): HostedCompany | undefined {
    return this.#companies.get(slug);
  }

  /** The company with this id, as other offices name it. */
  byId(id: string): HostedCompany | undefined {
    for (const company of this.#companies.values()) if (company.id === id) return company;
    return undefined;
  }

  get syncSeconds(): number {
    return this.#options.syncSeconds ?? SYNC_SECONDS;
  }

  /**
   * Records where other offices reach this one in each company it can sync, now and as companies
   * are created or opened, unless the ledger already says so (ADR-0029).
   */
  async setMeshListener(listener: { url: string; addresses: readonly string[] }): Promise<void> {
    this.#meshUrl = listener.url;
    this.#meshAddresses = [...listener.addresses];
    for (const company of this.#companies.values()) await this.#advertise(company);
  }

  /** Advertises this office again in every company, after what it can do changed (ADR-0031). */
  async advertiseAll(): Promise<void> {
    for (const company of this.#companies.values()) {
      try {
        await this.#advertise(company);
      } catch (error) {
        this.#options.logger.warn('Could not advertise this office', {
          slug: company.slug,
          error: (error as Error).message,
        });
      }
    }
  }

  /** What the mesh listener needs to answer for a company, if this office syncs it. */
  meshCompany(id: string): MeshCompany | undefined {
    const company = this.byId(id);
    if (!company) return undefined;
    return {
      id: company.id,
      slug: company.slug,
      ledger: company.ledger,
      publicKeyFor: enrolledKey(company),
      presence: company.presence,
    };
  }

  /** How the company syncs with its other offices. */
  async meshView(company: HostedCompany): Promise<MeshView> {
    const forks = await company.ledger.forks();
    const state = company.runner.state;
    const links = new Map((company.sync?.status() ?? []).map((link) => [link.office, link]));
    const time = (ms: number | null | undefined) =>
      ms === null || ms === undefined ? null : new Date(ms).toISOString();
    const agents = Object.values(state.org.agents).filter((a) => a.status !== 'archived');
    const floor = state.company?.floor ?? null;
    const { awayMinutes, fallbackMinutes } = placementSettings(company.definition.config);
    const now = this.#options.clock.now();
    const overseer = overseerReport(await this.#overseerInput(company));
    const officeName = (id: string) => state.offices[id]?.name ?? id;
    const relay = company.sync?.relayStatus() ?? null;
    return {
      listening: this.#meshUrl,
      advertised: [...(this.#meshAddresses ?? [])],
      syncSeconds: this.syncSeconds,
      protocol: this.#options.office.protocol,
      floor,
      readOnly: floorRefusal(state, this.#options.office),
      awayMinutes,
      fallbackMinutes,
      overseer: overseer.acting,
      isolated: overseer.isolated,
      stranded: overseer.stranded.map((agent) => ({
        agent: agent.agent,
        handle: agent.handle,
        office: agent.office,
        officeName: officeName(agent.office),
        reason: agent.reason,
        reasons: [...agent.reasons],
        reportedAt: time(agent.report?.at),
        pinned: agent.pinned,
        eligible: agent.eligible.map(officeName),
        moveTo: agent.choice
          ? {
              office: agent.choice.office,
              name: officeName(agent.choice.office),
              reason: agent.choice.reason,
            }
          : null,
        movesAt: time(agent.movesAt),
      })),
      offices: Object.values(state.offices).map((office) => {
        const link = links.get(office.id);
        const self = office.id === this.officeId;
        return {
          id: office.id,
          name: office.name,
          status: office.status,
          self,
          addresses: [...office.addresses],
          protocol: office.protocol,
          capabilities: office.capabilities,
          lastHeard: self ? null : time(company.presence.lastHeard(office.id, now)),
          away: office.status === 'enrolled' && company.isAway(office.id),
          behind: floor !== null && office.status === 'enrolled' && (office.protocol ?? 0) < floor,
          agents: agents.filter((a) => a.homeOffice === office.id).length,
          forkedAt: forks.get(office.id)?.forkedAt ?? null,
          address: link?.address ?? null,
          lastSynced: time(link?.lastSynced ?? company.lastSynced.get(office.id)),
          lastAttempt: time(link?.lastAttempt),
          lastError: link?.lastError ?? null,
          nextAttempt: office.status === 'enrolled' ? time(link?.nextAttempt) : null,
          failures: link?.failures ?? 0,
          pulled: link?.pulled ?? 0,
          pushed: link?.pushed ?? 0,
        };
      }),
      relay: relay && {
        url: relay.url,
        lastSynced: time(relay.lastSynced),
        lastAttempt: time(relay.lastAttempt),
        lastError: relay.lastError,
        nextAttempt: time(relay.nextAttempt),
        failures: relay.failures,
        took: relay.took,
        pushed: relay.pushed,
        lastRound: relay.lastRound && { ...relay.lastRound },
        dropped: relay.dropped,
        lastCompacted: time(relay.lastCompacted),
        skipped: relay.skipped,
        suspect: relay.suspect,
        offices: relay.offices.map((files) => ({
          id: files.office,
          name: officeName(files.office),
          self: files.office === this.officeId,
          bundles: files.bundles,
          newest: time(files.newest),
          stateAt: time(files.stateAt),
        })),
      },
      deferred: company.ledger.pendingCount,
      conflicts: conflictCounts(company),
      definitionProblem: company.definitionProblem,
    };
  }

  /** Syncs a company with every office that can be reached now. */
  async syncNow(slug: string): Promise<HostedCompany> {
    const company = this.require(slug);
    await company.sync?.syncNow();
    await company.runner.idle();
    return company;
  }

  /**
   * A single-use invite for the Board to give a new machine (ADR-0029). With `board`, the new
   * office's Board key is enrolled too, so it can act for the Board (ADR-0030).
   */
  invite(slug: string, ttlMinutes: number, board = false): InviteResponse {
    const company = this.require(slug);
    const refusal = company.boardRefusal();
    if (refusal) throw new ApiError('forbidden', refusal);
    if (!company.companyKey) {
      throw new ApiError('conflict', 'This office has no key for the company, so it cannot invite');
    }
    const addresses = this.#meshAddresses ?? [];
    if (addresses.length === 0) {
      throw new ApiError(
        'conflict',
        'The mesh listener is off, so a new office could not reach this one. Set mesh.listen in config.yaml and restart the daemon',
      );
    }
    const self = this.officeId;
    const held = this.#invites.add(
      createInvite({ company: company.id, office: self, addresses }),
      ttlMinutes * 60_000,
      board,
    );
    this.#options.logger.info('Made an invite to the company', {
      slug,
      board,
      expiresAt: new Date(held.expiresAt).toISOString(),
    });
    return {
      code: encodePairingCode(held.invite),
      company: company.slug,
      expiresAt: new Date(held.expiresAt).toISOString(),
      office: {
        id: self,
        name: company.runner.state.offices[self]?.name ?? this.#options.office.name,
      },
      addresses: [...addresses],
      board,
    };
  }

  /**
   * Answers a new office's request to join, sent to the mesh listener: enrolls it as the Board,
   * whose invite it holds, and hands it the company key.
   */
  async acceptJoin(input: unknown): Promise<{ status: number; body: unknown }> {
    const refused = (status: number, code: string, message: string) => ({
      status,
      body: { error: { code, message } },
    });
    const id = (input as { invite?: unknown } | null)?.invite;
    const held = typeof id === 'string' ? this.#invites.get(id) : undefined;
    if (!held) {
      return refused(404, 'not_found', 'The invite is unknown or has expired; make a new one');
    }
    const checked = checkJoinRequest(input, held.invite);
    if (!checked.ok) {
      if (checked.security) {
        this.#options.logger.warn('Refused a request to join', { reason: checked.reason });
      }
      return refused(
        checked.security ? 403 : 400,
        checked.security ? 'forbidden' : 'bad_request',
        checked.reason,
      );
    }
    const request = checked.value;
    const company = this.byId(held.invite.company);
    if (!company?.companyKey)
      return refused(404, 'not_found', 'This office no longer has the company');
    await company.runner.idle();
    if (held.joined && held.joined.office !== request.office) {
      return refused(403, 'forbidden', 'The invite was already used by another office');
    }
    const existing = company.runner.state.offices[request.office];
    if (existing && existing.status !== 'enrolled') {
      return refused(403, 'forbidden', `That office was ${existing.status}; it cannot join again`);
    }
    if (!existing && !held.joined) {
      const refusal = company.boardRefusal();
      if (refusal) return refused(403, 'forbidden', refusal);
      const floor = company.runner.state.company?.floor ?? null;
      if (floor !== null && request.protocol < floor) {
        return refused(403, 'forbidden', needsProtocol(floor));
      }
      const keyed = !!company.runner.state.company?.boardSince;
      if (held.board && keyed && !request.boardKey) {
        return refused(
          400,
          'bad_request',
          'The joining office has no Board key to enroll; update Directorate there, or make an invite without --board',
        );
      }
      const drafts: EventDraft[] = [
        {
          type: EVENT_TYPES.officeEnrolled,
          actor: 'board',
          subject: request.office,
          payload: { office: request.office, publicKey: request.publicKey, name: request.name },
        },
      ];
      if (held.board && keyed && request.boardKey) {
        drafts.push({
          type: EVENT_TYPES.boardEnrolled,
          actor: 'board',
          subject: request.office,
          payload: { key: request.boardKey, office: request.office, name: request.name },
        });
      }
      // Using the invite and enrolling the office happen together.
      held.joined = { office: request.office };
      try {
        await company.ledger.append(drafts);
      } catch (error) {
        held.joined = null;
        if (error instanceof ApiError && error.code === 'forbidden') {
          return refused(403, 'forbidden', error.message);
        }
        throw error;
      }
      await company.runner.idle();
      this.#options.logger.info('An office joined the company', {
        slug: company.slug,
        office: request.office,
        name: request.name,
        board: drafts.length > 1,
      });
    }
    held.joined ??= { office: request.office };
    const state = company.runner.state;
    const founder = state.company ? state.offices[state.company.foundingOffice] : undefined;
    if (!state.company || !founder) throw new Error('The company has no founding office');
    const self = this.officeId;
    return {
      status: 200,
      body: buildWelcome(held.invite, request, {
        keys: this.#options.office.keys,
        name: state.offices[self]?.name ?? this.#options.office.name,
        companyKey: company.companyKey,
        anchors: {
          foundingOffice: founder.id,
          foundingKey: founder.publicKey,
          genesis: state.company.genesis,
        },
      }),
    };
  }

  /**
   * Joins a company with an invite from one of its offices (ADR-0029): asks that office to enroll
   * this one, copies the ledger from it, writes the company's files from the ledger and hosts it.
   */
  async join(request: JoinCompanyRequest): Promise<JoinResponse> {
    const decoded = decodePairingCode(request.code);
    if (!decoded.ok) throw new ApiError('bad_request', decoded.reason);
    const invite = decoded.value;
    const { office, clock, logger, companiesDir } = this.#options;
    if (invite.office === office.keys.officeId) {
      throw new ApiError(
        'bad_request',
        'This office made the invite; use it on the machine that should join',
      );
    }
    const hosted = this.byId(invite.company);
    if (hosted) {
      throw new ApiError('conflict', `This office already has the company, as "${hosted.slug}"`);
    }
    if (request.slug && (this.#companies.has(request.slug) || this.#creating.has(request.slug))) {
      throw new ApiError('conflict', `This office already has a company "${request.slug}"`);
    }
    if (this.#joining.has(invite.company)) {
      throw new ApiError('conflict', 'This office is already joining the company');
    }
    this.#joining.add(invite.company);
    const staging = companyPaths(companiesDir, `.joining-${invite.company}`);
    let keySaved = false;
    try {
      const joinRequest = buildJoinRequest(invite, office.keys, {
        name: office.name,
        addresses: this.#meshAddresses ?? [],
        boardKey: office.boardKeys.publicKey,
        protocol: office.protocol,
      });
      let answered: { url: string; answer: unknown };
      try {
        answered = await requestToJoin(invite, joinRequest);
      } catch (error) {
        if (!(error instanceof MeshRequestError)) throw error;
        if (error.status === null) {
          throw new ApiError(
            'bad_gateway',
            `Could not reach the office that made the invite: ${error.message}`,
          );
        }
        throw new ApiError(
          error.status === 404 ? 'not_found' : error.status === 403 ? 'forbidden' : 'bad_gateway',
          `The office that made the invite refused: ${error.message}`,
        );
      }
      const opened = openWelcome(answered.answer, invite, joinRequest);
      if (!opened.ok) {
        throw new ApiError(
          'bad_gateway',
          `The answer to the join request was refused: ${opened.reason}`,
        );
      }
      const { companyKey, anchors, inviter } = opened.value;

      await rm(staging.dir, { recursive: true, force: true });
      await mkdir(staging.stateDir, { recursive: true });
      await saveCompanyKey(office, invite.company, companyKey);
      keySaved = true;
      const store = SqliteEventStore.open(staging.database);
      let slug: string;
      let name: string;
      try {
        const copy = await openCompany({
          keys: office.keys,
          store,
          clock,
          company: invite.company,
          bootstrap: [
            { office: anchors.foundingOffice, publicKey: anchors.foundingKey },
            { office: inviter.office, publicKey: inviter.publicKey },
          ],
        });
        const report = await syncWith(
          copy.ledger,
          httpMeshPeer({
            url: answered.url,
            company: invite.company,
            office: inviter.office,
            keys: office.keys,
            publicKeyFor: (id) => (id === inviter.office ? inviter.publicKey : undefined),
            clock,
          }),
        ).catch((error: unknown) => {
          throw new ApiError(
            'bad_gateway',
            `Could not copy the company: ${(error as Error).message}`,
          );
        });
        if (report.stopped) {
          throw new ApiError('bad_gateway', `Copying the company stopped: ${report.stopped}`);
        }
        const runner = companyModelRunner(store);
        const unfollow = runner.follow(copy.ledger, () => {});
        try {
          await runner.idle();
          const state = runner.state;
          const self = state.offices[office.keys.officeId];
          if (
            state.company?.id !== invite.company ||
            state.company.genesis !== anchors.genesis ||
            state.company.foundingOffice !== anchors.foundingOffice ||
            state.offices[inviter.office]?.status !== 'enrolled' ||
            self?.status !== 'enrolled'
          ) {
            throw new ApiError(
              'bad_gateway',
              "The company's ledger does not match the invite, or does not enroll this office",
            );
          }
          slug = request.slug ?? state.company.slug;
          name = self.name;
          if (
            this.#companies.has(slug) ||
            this.#creating.has(slug) ||
            (await exists(companyPaths(companiesDir, slug).dir))
          ) {
            throw new ApiError(
              'conflict',
              `This office already has a company "${slug}"; join with another slug to host it under that one`,
            );
          }
          // The files, and the baseline that says they came from the ledger.
          const mirror = new FilesMirror({
            slug,
            company: invite.company,
            dir: staging.dir,
            stateDir: staging.stateDir,
            ledger: copy.ledger,
            runner,
            logger,
            definition: () => {
              throw new Error('A company that is joining has no definition yet');
            },
            queue: (task) => task(),
            reload: async () => {},
          });
          await mirror.run('system');
          await writeFile(join(staging.dir, '.gitignore'), GITIGNORE);
        } finally {
          unfollow();
          await runner.idle();
        }
      } finally {
        await store.close();
      }

      if (this.#companies.has(slug) || this.#creating.has(slug)) {
        throw new ApiError('conflict', `This office already has a company "${slug}"`);
      }
      this.#creating.add(slug);
      try {
        const target = companyPaths(companiesDir, slug).dir;
        await rename(staging.dir, target);
        let company: HostedCompany;
        try {
          company = await this.#open(slug);
        } catch (error) {
          await rm(target, { recursive: true, force: true });
          throw error;
        }
        logger.info('Joined the company', { slug, through: inviter.name });
        return {
          company: describe(company),
          through: { id: inviter.office, name: inviter.name },
          office: { id: office.keys.officeId, name },
          board: company.boardRefusal() === null,
        };
      } finally {
        this.#creating.delete(slug);
      }
    } catch (error) {
      await rm(staging.dir, { recursive: true, force: true });
      if (keySaved && !this.byId(invite.company)) await removeCompanyKey(office, invite.company);
      throw error;
    } finally {
      this.#joining.delete(invite.company);
    }
  }

  async #startSync(company: HostedCompany): Promise<void> {
    if (company.sync) return;
    const { office, clock, logger } = this.#options;
    const relay = await this.#relay(company);
    if (company.sync) return;
    company.sync = new MeshSync({
      company: {
        id: company.id,
        slug: company.slug,
        ledger: company.ledger,
        state: () => company.runner.state,
        idle: () => company.runner.idle(),
        lastSynced: company.lastSynced,
        presence: company.presence,
      },
      keys: office.keys,
      publicKeyFor: enrolledKey(company),
      clock,
      logger,
      syncSeconds: this.syncSeconds,
      peers: this.#peers,
      beforeRound: () => company.files.sync(),
      afterRound: async () => {
        await this.#oversee(company);
      },
      relay,
    });
    company.sync.start();
  }

  /** The company's git relay, if `mesh.relays` names one (ADR-0034). */
  async #relay(company: HostedCompany): Promise<MeshRelay | undefined> {
    const url = this.#options.relays?.[company.slug];
    if (!url) return undefined;
    const { office } = this.#options;
    const { stateDir } = companyPaths(this.#options.companiesDir, company.slug);
    const file = join(stateDir, 'relay.json');
    return {
      url,
      store: new GitRelay({
        url,
        dir: join(stateDir, 'relay.git'),
        company: company.id,
        office: office.keys.officeId,
        identity: {
          name: `Directorate (${office.name})`,
          email: `${office.keys.officeId.toLowerCase()}@offices.directorate.local`,
        },
      }),
      memory: await loadRelayMemory(file, url),
      save: (memory) => saveRelayMemory(file, url, memory),
      box: office.boxKeys,
      compactAt: this.#options.relayCompactAt,
    };
  }

  /**
   * Records where other offices reach this one, the protocol it speaks, its Board key and what it
   * can do, unless the ledger already says so (ADR-0029, ADR-0030, ADR-0031). An office does this
   * before it writes anything else, so a protocol floor in its past never holds its entries back.
   * Without a mesh listener it keeps the addresses it advertised before.
   */
  async #advertise(company: HostedCompany): Promise<void> {
    await company.runner.idle();
    const recorded = company.runner.state.offices[this.officeId];
    const draft = this.#advertisement(recorded?.addresses);
    const { addresses, boardKey, capabilities } = draft.payload as OfficeAdvertisedPayload;
    if (
      recorded?.status !== 'enrolled' ||
      (recorded.protocol === this.#options.office.protocol &&
        recorded.boardKey === boardKey &&
        canonicalJson(recorded.capabilities) === canonicalJson(capabilities ?? null) &&
        recorded.addresses.length === addresses.length &&
        recorded.addresses.every((address, i) => address === addresses[i]))
    ) {
      return;
    }
    await company.ledger.append([draft]);
    await company.runner.idle();
    this.#options.logger.info('Advertised this office to the company', {
      slug: company.slug,
      addresses,
    });
  }

  #advertisement(recorded: readonly string[] = []): EventDraft {
    const self = this.officeId;
    return {
      type: EVENT_TYPES.officeAdvertised,
      actor: 'system',
      subject: self,
      payload: {
        office: self,
        addresses: [...(this.#meshAddresses ?? recorded)],
        protocol: this.#options.office.protocol,
        boardKey: this.#options.office.boardKeys.publicKey,
        capabilities: this.#capabilities(),
      },
    };
  }

  #capabilities(): OfficeCapabilities {
    return (
      this.#options.capabilities?.() ??
      officeCapabilities({
        providers: this.#options.knownProviders?.() ?? [this.#options.provider.id],
        tools: [],
        labels: {},
      })
    );
  }

  require(slug: string): HostedCompany {
    const company = this.#companies.get(slug);
    if (!company) throw new ApiError('not_found', `No company "${slug}"`);
    return company;
  }

  /** Creates a company repo from a template and founds its ledger with this office as the first member. */
  async create(request: { name: string; slug?: string | undefined; template: string }): Promise<{
    company: HostedCompany;
    events: SignedEvent[];
  }> {
    const slug = request.slug ?? slugify(request.name);
    if (!slug)
      throw new ApiError('bad_request', 'The name has no letters or digits; choose a slug');
    if (this.#companies.has(slug) || this.#creating.has(slug)) {
      throw new ApiError('conflict', `A company with slug "${slug}" already exists`);
    }
    this.#creating.add(slug);
    try {
      const paths = companyPaths(this.#options.companiesDir, slug);
      if (await exists(paths.dir)) {
        throw new ApiError('conflict', `The folder for "${slug}" already exists`, {
          path: paths.dir,
        });
      }
      const files = await this.#options.templates.files(request.template);
      if (!files) throw new ApiError('not_found', `No template "${request.template}"`);
      const instance = instantiateTemplate(files, { name: request.name, slug });
      if (!instance.ok) {
        throw new ApiError('bad_request', 'The company could not be created from this template', {
          problems: instance.problems,
        });
      }

      await writeCompanyRepo(paths.dir, instance.value.files);
      let store: SqliteEventStore | undefined;
      try {
        await mkdir(paths.stateDir, { recursive: true });
        store = SqliteEventStore.open(paths.database);
        const { office, clock } = this.#options;
        const gate = this.#writeGate();
        const founded = await foundCompany({
          keys: office.keys,
          boardKeys: office.boardKeys,
          authorize: gate.authorize,
          store,
          clock,
          name: request.name,
          slug,
          officeName: office.name,
          template: instance.value.template.id,
          autonomy: instance.value.company.config.autonomy,
        });
        // Say what this office speaks and record that as the company's protocol floor (ADR-0030),
        // then the org (ADR-0023): every department and agent, homed here, and the company's
        // budget (ADR-0027).
        const budget = companyBudgetDraft(
          emptyBudget(),
          instance.value.company.config,
          founded.genesis.id,
        );
        const seed = await founded.ledger.append([
          { ...this.#advertisement(), causationId: founded.genesis.id },
          {
            type: EVENT_TYPES.protocolRaised,
            actor: 'board',
            subject: founded.company,
            payload: { floor: this.#options.office.protocol },
            causationId: founded.genesis.id,
          },
          ...orgSeedDrafts(instance.value.company, {
            homeOffice: office.keys.officeId,
            causationId: founded.genesis.id,
          }),
          ...(budget ? [budget] : []),
        ]);
        const company = await this.#host(slug, paths.dir, store, founded, instance.value.company);
        gate.hosted = company;
        company.companyKey = await createCompanyKey(office, founded.company);
        await this.#advertise(company);
        await this.#startSync(company);
        await saveDefinition(paths.stateDir, instance.value.files);
        await this.#commit(
          company,
          `Create ${request.name} from the ${instance.value.template.id} template`,
          founded.genesis.id,
        );
        const recorded: SignedEvent[] = [];
        await this.#queueFiles(company, async () => {
          recorded.push(...(await company.files.run('system', founded.genesis.id)));
        });
        company.files.start();
        company.wiki.start();
        await company.wiki.reconcile();
        this.#options.logger.info('Company created', {
          slug,
          company: company.id,
          template: request.template,
        });
        await company.scheduler.start();
        company.embedder.start();
        return { company, events: [founded.genesis, ...seed, ...recorded] };
      } catch (error) {
        const hosted = this.#companies.get(slug);
        if (hosted) {
          await hosted.sync?.close();
          await hosted.scheduler.stop();
          hosted.files.close();
          await hosted.wiki.close();
          hosted.unfollow();
          await hosted.embedder.stop();
          hosted.search.close();
          this.#companies.delete(slug);
        }
        await store?.close();
        await rm(paths.dir, { recursive: true, force: true });
        throw error;
      }
    } finally {
      this.#creating.delete(slug);
    }
  }

  /** A Board decision: records `autonomy.changed` and mirrors it into company.yaml. */
  async setAutonomy(
    slug: string,
    autonomy: Autonomy,
  ): Promise<{ company: HostedCompany; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    if (company.runner.state.company?.autonomy === autonomy) return { company, events: [] };
    const events = await company.ledger.append({
      type: EVENT_TYPES.autonomyChanged,
      actor: 'board',
      subject: company.id,
      payload: { autonomy },
    });
    await company.runner.idle();
    await this.writeConfig(company, { autonomy }, `Set autonomy to ${autonomy}`, events[0]?.id);
    return { company, events };
  }

  /**
   * The Board sets the model agents use (ADR-0028): that of every agent with no model of its own,
   * of one tier, or of one agent. It writes `company.yaml` or the agent's file, reloads the
   * definition and commits the file as the Board. A model whose provider this daemon does not serve
   * is refused.
   */
  async setModel(
    slug: string,
    request: SetModelRequest,
  ): Promise<{ company: HostedCompany; changed: boolean }> {
    const company = this.require(slug);
    await company.runner.idle();
    const { provider } = parseModelRef(request.model);
    const known = this.#options.knownProviders?.() ?? [this.#options.provider.id];
    if (!known.includes(provider)) {
      throw new ApiError(
        'bad_request',
        `This daemon has no provider "${provider}"; add one with: directorate provider add ${provider} --base-url <url>`,
      );
    }
    let write: () => Promise<void>;
    if (request.agent) {
      const entry = findAgent(company, request.agent);
      const file = company.definition.agents.find((a) => a.frontmatter.id === entry.id);
      if (!file) {
        throw new ApiError('conflict', `@${entry.handle} has no file in the company repo yet`);
      }
      if (file.frontmatter.model === request.model) return { company, changed: false };
      write = async () => {
        const path = join(company.dir, file.path);
        const parts = splitFrontmatter(await readFile(path, 'utf8'));
        if (!parts) throw new Error(`${file.path} has no frontmatter`);
        const frontmatter = insertYamlKeys(
          parts.frontmatter,
          { model: request.model },
          Number.MAX_SAFE_INTEGER,
        );
        await writeFile(path, `---\n${frontmatter.trimEnd()}\n---\n${parts.body}`);
        await this.#reloadDefinition(company, 'The company files are invalid after a model change');
        await this.#commit(
          company,
          `Set @${entry.handle}'s model to ${request.model}`,
          undefined,
          BOARD_IDENTITY,
          [file.path],
        );
        await company.files.run();
      };
    } else {
      const models = company.definition.config.models;
      const next = request.tier
        ? { ...models, [request.tier]: request.model }
        : { default: request.model };
      if (JSON.stringify(next) === JSON.stringify(models)) return { company, changed: false };
      write = () =>
        this.#writeConfigNow(
          company,
          { models: next },
          request.tier
            ? `Set the ${request.tier}' model to ${request.model}`
            : `Set the company's model to ${request.model}`,
        );
    }
    let failure: unknown;
    await this.#queueFiles(company, () =>
      write().catch((error: unknown) => {
        failure = error;
      }),
    );
    if (failure) throw failure;
    return { company, changed: true };
  }

  /**
   * The Board hires an individual contributor (ADR-0027), homed at this office. The response waits
   * for the agent's file to be written.
   */
  async hire(
    slug: string,
    request: HireRequest,
  ): Promise<{ company: HostedCompany; agent: string; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const placement = await observed(company);
    const hire = draftHire({
      model: company.runner.state,
      definition: company.definition,
      request,
      actor: 'board',
      homeOffice: this.#options.office.keys.officeId,
      placement,
      ids: systemIdSource,
    });
    if (!hire.ok) throw refusal(hire.reason);
    const events = await company.ledger.append(hire.draft);
    await company.runner.idle();
    const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
    if (rejected) {
      throw new ApiError('conflict', `The hire was recorded but rejected: ${rejected.reason}`);
    }
    await this.#queueFiles(company, () => this.#writeHires(company));
    return { company, agent: hire.payload.agent, events };
  }

  /** The Board pauses an agent, so it does not wake, or resumes it (ADR-0027). */
  async setAgentStatus(
    slug: string,
    ref: string,
    status: 'paused' | 'active',
    reason: string,
  ): Promise<{ company: HostedCompany; agent: string; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const drafted = draftStatusChange(company.runner.state.org, ref, status, reason);
    return { company, ...(await this.#recordChange(company, drafted)) };
  }

  /**
   * The Board offboards an agent (ADR-0027): its open tasks go to the successor with the handoff
   * note. The response waits for its file to be moved to `agents/archived/`.
   */
  async offboard(
    slug: string,
    ref: string,
    request: OffboardRequest,
  ): Promise<{ company: HostedCompany; agent: string; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const drafted = draftOffboarding(company.runner.state.org, ref, request);
    const recorded = await this.#recordChange(company, drafted);
    await this.#queueFiles(company, () => this.#archiveFiles(company));
    return { company, ...recorded };
  }

  /**
   * The Board moves an agent to another enrolled office (ADR-0029). Moving it away from another
   * office that has not synced with this one lately is refused unless forced: that office would go
   * on waking the agent until it heard of the move.
   */
  async moveAgent(
    slug: string,
    ref: string,
    request: AgentMoveRequest,
  ): Promise<{ company: HostedCompany; agent: string; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const state = company.runner.state;
    const drafted = draftMove(state, state.org, ref, request.office);
    if (drafted.ok && !request.force) {
      const entry = buildOrgIndex(company.definition, state.org).agents.find(
        (agent) => agent.id === drafted.agent.id,
      );
      const fit = entry
        ? eligibility({ state, ...(await observed(company)) }, placementSubject(entry)).find(
            (office) => office.office === drafted.office.id,
          )
        : undefined;
      if (fit && !fit.eligible) {
        throw new ApiError(
          'conflict',
          `${fit.name} cannot host @${drafted.agent.handle}: ${fit.reasons.join('; ')}. Choose another office, or force the move`,
        );
      }
    }
    const home = drafted.ok ? drafted.agent.homeOffice : this.officeId;
    // A revoked office's word no longer counts, so there is nothing to wait for.
    const away = state.offices[home]?.status === 'enrolled' && home !== this.officeId;
    if (drafted.ok && away && !request.force) {
      const synced = company.lastSynced.get(home);
      if (
        synced === undefined ||
        this.#options.clock.now() - synced > this.syncSeconds * 4 * 1000
      ) {
        const office = state.offices[home]?.name ?? home;
        const when = synced === undefined ? 'yet' : 'lately';
        throw new ApiError(
          'conflict',
          `@${drafted.agent.handle} works from ${office}, which has not synced with this office ${when}, so it would go on waking @${drafted.agent.handle} until it does. Move the agent from there, or force the move`,
        );
      }
    }
    return { company, ...(await this.#recordChange(company, drafted)) };
  }

  /** Records one of the Board's changes to an agent, unless the rules refuse it. */
  /**
   * The Board revokes another office of the company (ADR-0029). The offices that hear of it refuse
   * its requests, and its entries after this one, from then on. The Overseer then moves the agents
   * whose home it was to offices that can host them (ADR-0031); the ones it leaves, pinned or with
   * nowhere to go, are not woken anywhere until the Board moves them, so they are listed.
   */
  async revokeOffice(
    slug: string,
    ref: string,
    request: RevokeOfficeRequest,
  ): Promise<{
    company: HostedCompany;
    office: RevokeOfficeResponse['office'];
    agents: string[];
    moved: RevokeOfficeResponse['moved'];
    events: SignedEvent[];
  }> {
    const company = this.require(slug);
    await company.runner.idle();
    const found = officeByRef(company.runner.state, ref);
    if (!found.ok) throw refusal(found.reason);
    const { office } = found;
    if (office.id === this.officeId) {
      throw new ApiError(
        'bad_request',
        'An office cannot revoke itself; revoke it from another office of the company',
      );
    }
    const events = await company.ledger.append({
      type: EVENT_TYPES.officeRevoked,
      actor: 'board',
      subject: office.id,
      payload: { office: office.id, reason: request.reason },
    });
    await company.runner.idle();
    const state = company.runner.state;
    const rejected = state.rejected.find((r) => r.id === events[0]?.id);
    if (rejected) {
      throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
    }
    this.#options.logger.info('Revoked an office', { slug, office: office.id, name: office.name });
    const overseen = await this.#oversee(company);
    const after = company.runner.state;
    const rejectedIds = new Set(after.rejected.map((r) => r.id));
    const moved = overseen
      .filter((e) => e.type === EVENT_TYPES.agentRehomed && !rejectedIds.has(e.id))
      .map((e) => {
        const { agent, office: to } = e.payload as { agent: string; office: string };
        return {
          agent: after.org.agents[agent]?.handle ?? agent,
          office: after.offices[to]?.name ?? to,
        };
      })
      .sort((a, b) => (a.agent < b.agent ? -1 : 1));
    const agents = Object.values(after.org.agents)
      .filter((agent) => agent.status !== 'archived' && agent.homeOffice === office.id)
      .map((agent) => agent.handle)
      .sort();
    return {
      company,
      office: { id: office.id, name: office.name, status: after.offices[office.id]?.status ?? '' },
      agents,
      moved,
      events,
    };
  }

  /** The offices that can act for the company's Board (ADR-0030). */
  async board(slug: string): Promise<BoardView> {
    const company = this.require(slug);
    await company.runner.idle();
    return boardView(company, this.#options.office);
  }

  /**
   * The Board lets another office act for it (ADR-0030), enrolling the Board key the office
   * advertised. An office joined with an invite made with `--board` can already.
   */
  async grantBoard(
    slug: string,
    ref: string,
  ): Promise<BoardChangeResponse & { company: HostedCompany; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const state = company.runner.state;
    if (!state.company?.boardSince) {
      throw new ApiError(
        'conflict',
        boardRefusal(state, this.#options.office, slug) ?? ADOPT_FIRST,
      );
    }
    const found = officeByRef(state, ref);
    if (!found.ok) throw refusal(found.reason);
    const { office } = found;
    if (office.status !== 'enrolled')
      throw new ApiError('conflict', `${office.name} is ${office.status}`);
    if (
      Object.values(state.boards).some((b) => b.office === office.id && b.status === 'enrolled')
    ) {
      throw new ApiError('conflict', `${office.name} can already act for the Board`);
    }
    if (!office.boardKey) {
      throw new ApiError(
        'conflict',
        `${office.name} has not told the company its Board key yet. Start its daemon with the mesh listener on and sync, or invite it again with --board`,
      );
    }
    if (state.boards[office.boardKey]) {
      throw new ApiError(
        'conflict',
        `${office.name}'s Board key was revoked; it cannot be granted again`,
      );
    }
    const events = await this.#recordBoardChange(company, {
      type: EVENT_TYPES.boardEnrolled,
      actor: 'board',
      subject: office.id,
      payload: { key: office.boardKey, office: office.id, name: office.name },
    });
    this.#options.logger.info('Let an office act for the Board', {
      slug,
      office: office.id,
      name: office.name,
    });
    return {
      company,
      events,
      board: boardView(company, this.#options.office),
      office: { id: office.id, name: office.name },
    };
  }

  /** The Board stops an office acting for it, which stays enrolled as an office (ADR-0030). */
  async revokeBoard(
    slug: string,
    ref: string,
  ): Promise<BoardChangeResponse & { company: HostedCompany; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const state = company.runner.state;
    const found = officeByRef(state, ref);
    if (!found.ok) throw refusal(found.reason);
    const { office } = found;
    const device = Object.values(state.boards).find(
      (b) => b.office === office.id && b.status === 'enrolled',
    );
    if (!device) throw new ApiError('conflict', `${office.name} cannot act for the Board`);
    if (!Object.values(state.boards).some((b) => b.status === 'enrolled' && b !== device)) {
      throw new ApiError(
        'conflict',
        `${office.name} is the only office that can act for the Board; grant another first`,
      );
    }
    const events = await this.#recordBoardChange(company, {
      type: EVENT_TYPES.boardRevoked,
      actor: 'board',
      subject: office.id,
      payload: { key: device.key },
    });
    this.#options.logger.info('Stopped an office acting for the Board', {
      slug,
      office: office.id,
      name: office.name,
    });
    return {
      company,
      events,
      board: boardView(company, this.#options.office),
      office: { id: office.id, name: office.name },
    };
  }

  /**
   * The Board raises the lowest protocol the company's offices need (ADR-0030), once every office
   * it trusts has said it speaks it. An office that hears of the raise and has not said it speaks
   * that protocol is read-only until it does.
   */
  async raiseFloor(
    slug: string,
    floor: number,
  ): Promise<{ company: HostedCompany; floor: number; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const refused = company.boardRefusal();
    if (refused) throw new ApiError('forbidden', refused);
    const state = company.runner.state;
    const current = state.company?.floor ?? null;
    if (current !== null && floor <= current) {
      throw new ApiError('conflict', `The company already needs protocol ${current}`);
    }
    const behind = Object.values(state.offices).filter(
      (office) => office.status === 'enrolled' && (office.protocol ?? 0) < floor,
    );
    if (behind.length > 0) {
      const which = behind
        .map((o) => `${o.name} (${o.protocol === null ? 'has not said' : `speaks ${o.protocol}`})`)
        .join(', ');
      throw new ApiError(
        'conflict',
        `Not every office speaks protocol ${floor} yet: ${which}. Upgrade them and let them sync, or revoke or retire the ones that are gone`,
      );
    }
    const events = await this.#recordBoardChange(company, {
      type: EVENT_TYPES.protocolRaised,
      actor: 'board',
      subject: company.id,
      payload: { floor },
    });
    this.#options.logger.info('Raised the protocol floor', { slug, floor });
    return { company, floor: company.runner.state.company?.floor ?? floor, events };
  }

  /**
   * The unsigned Board decisions in this office's history of a company made before Board keys, by
   * office, for the Board to review before adopting Board keys (ADR-0030).
   */
  async boardAdoption(slug: string): Promise<BoardAdoptionView> {
    const company = this.require(slug);
    await company.runner.idle();
    const state = company.runner.state;
    return {
      adopted: state.company?.adoption?.entry ?? null,
      refusal: adoptionRefusal(state, this.#options.office),
      offices: state.company?.boardSince ? [] : await unsignedDecisions(company, this.officeId),
    };
  }

  /**
   * The Board adopts Board keys for a company made before them, at the office that founded it,
   * enrolling that office's Board key: the Board's unsigned decisions count from then on only if
   * this office had them and the Board did not exclude them (ADR-0030).
   */
  async adoptBoard(
    slug: string,
    exclude: readonly string[],
  ): Promise<BoardAdoptionResponse & { company: HostedCompany; events: SignedEvent[] }> {
    const company = this.require(slug);
    await company.runner.idle();
    const state = company.runner.state;
    const refused = adoptionRefusal(state, this.#options.office);
    if (refused) throw new ApiError('conflict', refused);
    const excluded = [...new Set(exclude)];
    const found = await company.store.getMany(excluded);
    const rejected = new Set(state.rejected.map((r) => r.id));
    const unknown = excluded.filter((id) => {
      const entry = found.get(id);
      return (
        !entry ||
        !needsBoardSignature(entry) ||
        rejected.has(id) ||
        entry.type === EVENT_TYPES.companyCreated
      );
    });
    if (unknown.length > 0) {
      throw new ApiError(
        'bad_request',
        `Not an unsigned Board decision that counts in this office's history: ${unknown.join(', ')}`,
      );
    }
    const events = await this.#adopt(company, excluded);
    return {
      company,
      events,
      board: boardView(company, this.#options.office),
      adoption: (events[0] as SignedEvent).id,
      excluded,
    };
  }

  async #adopt(company: HostedCompany, excluded: string[]): Promise<SignedEvent[]> {
    const office = this.officeId;
    const events = await this.#recordBoardChange(company, {
      type: EVENT_TYPES.boardEnrolled,
      actor: 'board',
      subject: office,
      payload: {
        key: this.#options.office.boardKeys.publicKey,
        office,
        name: company.runner.state.offices[office]?.name ?? this.#options.office.name,
        adoption: { excluded },
      },
    });
    this.#options.logger.info('Adopted Board keys', {
      slug: company.slug,
      excluded: excluded.length,
    });
    // This office can act for the Board now: it records what waited for that.
    await this.#seedOrg(company);
    void this.#queueFiles(company, () => this.#archiveFiles(company));
    void this.#queueFiles(company, () => this.#writeHires(company));
    void company.files.sync();
    return events;
  }

  /**
   * Adopts Board keys for a company made before them in which no other office was ever enrolled,
   * when it is opened: every decision in it is this office's own (ADR-0030).
   */
  async #adoptAlone(company: HostedCompany): Promise<void> {
    const state = company.runner.state;
    if (adoptionRefusal(state, this.#options.office) !== null) return;
    if (Object.keys(state.offices).some((id) => id !== this.officeId)) return;
    try {
      await this.#adopt(company, []);
    } catch (error) {
      this.#options.logger.error('Could not adopt Board keys', {
        slug: company.slug,
        error: (error as Error).message,
      });
    }
  }

  async #recordBoardChange(company: HostedCompany, draft: EventDraft): Promise<SignedEvent[]> {
    const events = await company.ledger.append(draft);
    await company.runner.idle();
    const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
    if (rejected) {
      throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
    }
    return events;
  }

  async #recordChange(
    company: HostedCompany,
    drafted: LifecycleDraft,
  ): Promise<{ agent: string; events: SignedEvent[] }> {
    if (!drafted.ok) throw refusal(drafted.reason);
    const denied = modelDenial(company.runner.state, drafted.draft, {
      office: this.officeId,
      ts: this.#options.clock.now(),
    });
    if (denied) throw refusal(denied);
    const events = await company.ledger.append(drafted.draft);
    await company.runner.idle();
    const rejected = company.runner.state.rejected.find((r) => r.id === events[0]?.id);
    if (rejected) {
      throw new ApiError('conflict', `The change was recorded but rejected: ${rejected.reason}`);
    }
    return { agent: drafted.agent.id, events };
  }

  /**
   * Mirrors a Board decision already in the ledger into `company.yaml`, commits it and records the
   * file, after the company's other file writes. `entries` are top-level keys of the file, which
   * replace the ones there.
   */
  async writeConfig(
    company: HostedCompany,
    entries: Partial<CompanyConfig>,
    message: string,
    event?: string,
    author: GitIdentity = BOARD_IDENTITY,
  ): Promise<void> {
    let failure: unknown;
    await this.#queueFiles(company, () =>
      this.#writeConfigNow(company, entries, message, event, author).catch((error: unknown) => {
        failure = error;
      }),
    );
    if (failure) throw failure;
  }

  /** {@link writeConfig}, from a task already on the company's file queue. */
  async #writeConfigNow(
    company: HostedCompany,
    entries: Partial<CompanyConfig>,
    message: string,
    event?: string,
    author: GitIdentity = BOARD_IDENTITY,
  ): Promise<void> {
    const path = join(company.dir, 'company.yaml');
    await writeFile(path, insertYamlKeys(await readFile(path, 'utf8'), entries));
    company.definition = {
      ...company.definition,
      config: { ...company.definition.config, ...entries },
    };
    await this.#commit(company, message, event, author);
    await company.files.run();
  }

  /** Runs a write to a company's files after those before it, once its projection is current. */
  #queueFiles(company: HostedCompany, task: () => Promise<void>): Promise<void> {
    const next = (this.#fileWrites.get(company.slug) ?? Promise.resolve())
      .then(() => company.runner.idle())
      .then(task)
      .catch((error) =>
        this.#options.logger.error('Could not write the company files', {
          slug: company.slug,
          error: (error as Error).message,
        }),
      );
    this.#fileWrites.set(company.slug, next);
    return next;
  }

  /**
   * Writes the file of each agent hired at runtime that has none yet, from its recorded definition
   * (ADR-0027), reloads the company's definition, and commits each file as whoever hired the agent.
   * A path that is already taken is left alone and logged.
   */
  async #writeHires(company: HostedCompany): Promise<void> {
    const org = company.runner.state.org;
    const filed = new Set(company.definition.agents.map((a) => a.frontmatter.id));
    const written: { record: AgentRecord; path: string }[] = [];
    for (const record of Object.values(org.agents)) {
      const text = renderAgentFile(record);
      if (text === null || record.status === 'archived' || filed.has(record.id)) continue;
      const path = `agents/${record.handle}.md`;
      if (await exists(join(company.dir, path))) {
        this.#options.logger.warn("Could not write a new hire's file: the path is taken", {
          slug: company.slug,
          handle: record.handle,
          path,
        });
        continue;
      }
      await writeFile(join(company.dir, path), text);
      written.push({ record, path });
    }
    if (written.length === 0) return;
    await this.#reloadDefinition(company, 'The company files are invalid after a hire');
    for (const { record, path } of written) {
      await this.#commit(
        company,
        `Hire @${record.handle} (${record.name}) into #${record.department}`,
        record.hiredBy,
        actorIdentity(record.hirer, org.agents[record.hirer]),
        [path],
      );
      this.#options.logger.info("Wrote a new hire's file", {
        slug: company.slug,
        handle: record.handle,
        path,
      });
    }
    await company.files.run('system');
  }

  /**
   * Moves the file of each offboarded agent still in `agents/` to `agents/archived/` (ADR-0027),
   * which frees its handle for a new hire, reloads the company's definition and commits each move as
   * the Board. A name already taken there gets the agent's id appended.
   */
  async #archiveFiles(company: HostedCompany): Promise<void> {
    const org = company.runner.state.org;
    const moved: { record: AgentRecord; from: string; to: string }[] = [];
    for (const file of company.definition.agents) {
      const record = org.agents[file.frontmatter.id ?? ''];
      if (record?.status !== 'archived') continue;
      const name = file.path.slice('agents/'.length, -'.md'.length);
      let to = `agents/archived/${name}.md`;
      if (await exists(join(company.dir, to))) to = `agents/archived/${name}-${record.id}.md`;
      await mkdir(join(company.dir, 'agents', 'archived'), { recursive: true });
      await rename(join(company.dir, file.path), join(company.dir, to));
      moved.push({ record, from: file.path, to });
    }
    if (moved.length === 0) return;
    await this.#reloadDefinition(company, 'The company files are invalid after an offboarding');
    for (const { record, from, to } of moved) {
      await this.#commit(
        company,
        `Offboard @${record.handle} (${record.name})`,
        record.statusChange?.entry,
        BOARD_IDENTITY,
        [from, to],
      );
      this.#options.logger.info("Archived an offboarded agent's file", {
        slug: company.slug,
        handle: record.handle,
        path: to,
      });
    }
    await company.files.run('system');
  }

  /**
   * Loads the company's definition from its files. If they do not load, the company keeps its
   * last valid definition and the problem is kept for its status.
   */
  async #reloadDefinition(company: HostedCompany, problem: string): Promise<void> {
    const files = await readCompanyRepo(company.dir);
    const loaded = loadCompany(files);
    if (loaded.ok) {
      company.definition = loaded.value;
      company.definitionProblem = null;
      await saveDefinition(companyPaths(this.#options.companiesDir, company.slug).stateDir, files);
      return;
    }
    const first = loaded.problems[0];
    company.definitionProblem = `${first?.path}: ${first?.message}`;
    this.#options.logger.error(problem, {
      slug: company.slug,
      problem: company.definitionProblem,
    });
  }

  /**
   * Writes the company's cap back to `company.yaml` when an agent changed it (the CFO, through the
   * Board's approval), so opening the company again does not take the file for the Board's edit.
   */
  async #writeBudgetBack(company: HostedCompany, event: SignedEvent): Promise<void> {
    const state = company.runner.state;
    const budget = state.governance.budget;
    const cap = budget.caps.company;
    if (!cap || cap.setBy !== event.id) return;
    const file = company.definition.config.budget;
    if (
      file.tokens_per_month === cap.tokens &&
      file.warn_at === budget.warnAt &&
      file.pause_at === budget.pauseAt
    ) {
      return;
    }
    const agent = state.org.agents[event.actor];
    try {
      await this.#writeConfigNow(
        company,
        {
          budget: {
            tokens_per_month: cap.tokens,
            warn_at: budget.warnAt,
            pause_at: budget.pauseAt,
          },
        },
        cap.tokens === null
          ? "Remove the company's token cap"
          : `Cap the company at ${cap.tokens} tokens a month`,
        event.id,
        actorIdentity(event.actor, agent),
      );
      this.#options.logger.info("Wrote the company's new cap to company.yaml", {
        slug: company.slug,
        by: agent ? agent.handle : event.actor,
        tokensPerMonth: cap.tokens,
      });
    } catch (error) {
      this.#options.logger.error("Could not write the company's cap to company.yaml", {
        slug: company.slug,
        error: (error as Error).message,
      });
    }
  }

  /**
   * Commits the company repo's pending changes, or only `paths`, if it is versioned. Failures are
   * logged, not thrown.
   */
  async #commit(
    company: HostedCompany,
    message: string,
    event?: string,
    author: GitIdentity = BOARD_IDENTITY,
    paths?: readonly string[],
  ): Promise<void> {
    const git = this.#options.git;
    if (!git) return;
    try {
      if (!(await git.isRepo(company.dir))) await git.init(company.dir);
      const head = await git.commitAll(company.dir, {
        message,
        author,
        ...(paths ? { paths } : {}),
        trailers: {
          ...(event ? { 'Directorate-Event': event } : {}),
          'Directorate-Office': this.#options.office.keys.officeId,
        },
      });
      if (head) company.head = head;
    } catch (error) {
      this.#options.logger.error('Could not commit the company repo', {
        slug: company.slug,
        error: (error as Error).message,
      });
    }
  }

  async close(): Promise<void> {
    if (this.#overseerTimer) clearInterval(this.#overseerTimer);
    this.#overseerTimer = null;
    this.#peers.close();
    for (const company of this.#companies.values()) {
      await company.sync?.close();
      await company.scheduler.stop();
      company.files.close();
      await company.wiki.close();
      company.unfollow();
      await company.runner.idle();
      await this.#fileWrites.get(company.slug);
      await company.embedder.stop();
      company.search.close();
      await company.store.close();
    }
    this.#companies.clear();
    this.#fileWrites.clear();
  }

  async #open(slug: string): Promise<HostedCompany> {
    const paths = companyPaths(this.#options.companiesDir, slug);
    if (!(await exists(paths.database)))
      throw new Error('It has no ledger (.directorate/state.db)');
    const files = await readCompanyRepo(paths.dir);
    let definition = loadCompany(files);
    let problem: string | null = null;
    if (definition.ok) {
      await saveDefinition(paths.stateDir, files);
    } else {
      const first = definition.problems[0];
      problem = `${first?.path}: ${first?.message}`;
      const saved = await readDefinition(paths.stateDir);
      const fallback = saved ? loadCompany(saved) : null;
      if (!fallback?.ok) throw new Error(`Its files are invalid: ${problem}`);
      definition = fallback;
      this.#options.logger.warn('The company files are invalid; using the last valid definition', {
        slug,
        problem,
      });
    }
    const store = SqliteEventStore.open(paths.database);
    let company: HostedCompany | undefined;
    try {
      const gate = this.#writeGate();
      const opened = await openCompany({
        keys: this.#options.office.keys,
        boardKeys: this.#options.office.boardKeys,
        authorize: gate.authorize,
        store,
        clock: this.#options.clock,
      });
      company = await this.#host(slug, paths.dir, store, opened, definition.value);
      gate.hosted = company;
      company.definitionProblem = problem;
      company.companyKey = await this.#companyKey(company);
      await this.#startSync(company);
      // Take back anything this office wrote that its copy lacks before writing more (ADR-0030).
      await company.sync?.catchUp();
      await company.runner.idle();
      await this.#advertise(company);
      await this.#adoptAlone(company);
      await this.#seedOrg(company);
      const hosted = company;
      // Record edits made while the daemon was down, including to the budget and autonomy, and
      // write what other offices changed (ADR-0029).
      await this.#queueFiles(hosted, async () => {
        await hosted.files.run();
      });
      await this.#queueFiles(hosted, () => this.#archiveFiles(hosted));
      await this.#queueFiles(hosted, () => this.#writeHires(hosted));
      company.files.start();
      company.wiki.start();
      await company.wiki.reconcile();
      await company.scheduler.start();
      company.embedder.start();
    } catch (error) {
      if (company) {
        await company.sync?.close();
        await company.scheduler.stop();
        company.files.close();
        await company.wiki.close();
        company.unfollow();
        await company.runner.idle();
        await company.embedder.stop();
        company.search.close();
        this.#companies.delete(slug);
      }
      await store.close();
      throw error;
    }
    const git = this.#options.git;
    if (git) {
      // Adopt companies created before versioning, and record edits made while the daemon was down.
      await this.#commit(
        company,
        (await git.isRepo(paths.dir))
          ? 'Record edits made outside Directorate'
          : 'Start versioning company files',
      );
    }
    return company;
  }

  /**
   * This office's copy of the company's key, or a new one if it founded the company before keys
   * existed (ADR-0029). Pairing hands it over; an office without it syncs, but cannot invite.
   */
  async #companyKey(company: HostedCompany): Promise<CompanyKey | null> {
    const { office, logger } = this.#options;
    let key: CompanyKey | undefined;
    try {
      key = await readCompanyKey(office, company.id);
    } catch (error) {
      logger.error('The company key cannot be read, so this office cannot invite offices to it', {
        slug: company.slug,
        error: (error as Error).message,
      });
      return null;
    }
    if (key) return key;
    if (company.runner.state.company?.foundingOffice !== office.keys.officeId) {
      logger.warn('This office has no key for the company, so it cannot invite offices to it', {
        slug: company.slug,
      });
      return null;
    }
    logger.info('Made a key for the company', { slug: company.slug });
    return createCompanyKey(office, company.id);
  }

  /**
   * Records the org of a company created before org records existed. Only the founding office
   * does this, so offices that join later never record a second copy.
   */
  async #seedOrg(company: HostedCompany): Promise<void> {
    const model = company.runner.state;
    const office = this.#options.office.keys.officeId;
    if (!model.company || model.company.foundingOffice !== office) return;
    // Departments are the Board's; a company made before Board keys records them once adopted.
    if (company.boardRefusal() !== null) return;
    if (Object.keys(model.org.agents).length > 0 || Object.keys(model.org.departments).length > 0) {
      return;
    }
    const events = await company.ledger.append(
      orgSeedDrafts(company.definition, { homeOffice: office, causationId: model.company.genesis }),
    );
    await company.runner.idle();
    this.#options.logger.info('Recorded the org of a company created before org records', {
      slug: company.slug,
      events: events.length,
    });
  }

  async #host(
    slug: string,
    dir: string,
    store: SqliteEventStore,
    opened: { company: string; ledger: Ledger; directory: KeyDirectory },
    definition: CompanyDefinition,
  ): Promise<HostedCompany> {
    const runner = companyModelRunner(store);
    const unfollow = runner.follow(opened.ledger, (error) =>
      this.#options.logger.error('Projection update failed', {
        slug,
        error: (error as Error).message,
      }),
    );
    await runner.idle();
    const { logger, office, clock, provider, agents } = this.#options;
    const handle = (agent: string) => runner.state.org.agents[agent]?.handle ?? agent;
    const settings = knowledgeSettings(definition.config);
    const embeddingModel = settings.embeddingModel;
    const search = new KnowledgeSearch(new SqliteTextIndex(), {
      now: () => clock.now(),
      messageDays: settings.messageDays,
      ...(embeddingModel
        ? {
            semantic: {
              model: embeddingModel,
              embed: (request) =>
                provider.embed
                  ? provider.embed(request)
                  : Promise.reject(
                      new ModelProviderError('invalid_request', 'The provider cannot embed text'),
                    ),
              store: new SqliteVectorStore(
                join(companyPaths(this.#options.companiesDir, slug).stateDir, 'embeddings.db'),
              ),
              restricted: settings.embedRestricted,
            },
          }
        : {}),
    });
    const scheduler = new Scheduler({
      ledger: opened.ledger,
      search,
      state: async () => {
        await runner.idle();
        return runner.state;
      },
      definition: () => company.definition,
      limits: () => runtimeLimits(company.definition.config),
      office: office.keys.officeId,
      provider,
      clock,
      automatic: agents !== false,
      halted: (model) => floorRefusal(model, office),
      offices: () => this.#observation(company),
      onWake: (agent, result) => {
        if (result.status === 'skipped') {
          logger.info('Wake skipped', { slug, agent: handle(agent), reason: result.reason });
          return;
        }
        logger.info('Agent slept', {
          slug,
          agent: handle(agent),
          outcome: result.outcome,
          ...(result.limit ? { limit: result.limit } : {}),
          ...(result.error ? { error: result.error } : {}),
          modelCalls: result.modelCalls,
          posted: result.posted.length,
        });
      },
      onRetry: (agent, delayMs) =>
        logger.info('Retrying the wake later', {
          slug,
          agent: handle(agent),
          inSeconds: Math.round(delayMs / 1000),
        }),
      onThreshold: ({ scope, period, level, spent, cap }) => {
        const [kind, id = ''] = scope.split(':');
        const name = kind === 'agent' ? `@${handle(id)}` : kind === 'department' ? `#${id}` : scope;
        logger.warn(level === 'pause' ? 'Budget paused' : 'Budget warning', {
          slug,
          scope: name,
          period,
          spent,
          cap,
        });
      },
      onError: (error) =>
        logger.error('Scheduling agents failed', { slug, error: (error as Error).message }),
    });
    // Approvals that reach the Board, and approved actions as they run, are logged as they arrive,
    // from any office. A company cap an agent changed here is written back to company.yaml, and
    // agents hired or offboarded here get their files; other offices record theirs as file events,
    // which the files mirror writes (ADR-0029).
    // Entries another office wrote show it was there when it wrote them (ADR-0031); the ledger's
    // heads say so for what this office took before it started.
    const presence = new Presence(office.keys.officeId);
    presence.hearEntries(
      [...opened.ledger.frontier()].map(([id, head]) => ({ office: id, hlc: head.hlc })),
      this.#options.clock.now(),
    );
    const unwatch = opened.ledger.subscribe((events, origin) => {
      const local = origin === 'local';
      if (!local) presence.hearEntries(events, this.#options.clock.now());
      // Directorate's own file writes are the Board's (ADR-0030). An office that cannot act for
      // the Board leaves them waiting, so offices that can write them for changes made elsewhere.
      const writes =
        local || (!!runner.state.company?.boardSince && company.boardRefusal() === null);
      const capped = events.filter(
        (e) =>
          e.type === EVENT_TYPES.budgetSet &&
          e.actor !== 'board' &&
          (e.payload as { scope?: string }).scope === 'company',
      );
      const last = capped.at(-1);
      if (local && last) void this.#queueFiles(company, () => this.#writeBudgetBack(company, last));
      // An offboarded agent's file moves out first, so a new hire can take its handle.
      if (writes && events.some((e) => e.type === EVENT_TYPES.agentOffboarded)) {
        void this.#queueFiles(company, () => this.#archiveFiles(company));
      }
      if (writes && events.some((e) => e.type === EVENT_TYPES.agentHired)) {
        void this.#queueFiles(company, () => this.#writeHires(company));
      }
      // Wiki edits waiting for this office to act for the Board are recorded once it can; file
      // edits are, at the start of the next sync round.
      if (
        company.wiki.waiting().length > 0 &&
        events.some((e) => e.type === EVENT_TYPES.boardEnrolled)
      ) {
        void company.wiki.reconcile();
      }
      for (const event of events) {
        if (event.type !== EVENT_TYPES.approvalExecuted) continue;
        const { approval, ok, error } = event.payload as {
          approval: string;
          ok: boolean;
          error: string | null;
        };
        if (ok) logger.info('Approved action ran', { slug, approval });
        else logger.warn('Approved action could not run', { slug, approval, error });
      }
      const asked = events
        .filter(
          (e) => e.type === EVENT_TYPES.approvalRequested || e.type === EVENT_TYPES.approvalDecided,
        )
        .map((e) => (e.payload as { approval: string }).approval);
      if (asked.length === 0) return;
      void runner.idle().then(() => {
        for (const id of new Set(asked)) {
          const approval = runner.state.governance.approvals[id];
          if (!approval || nextReviewer(approval) !== 'board') continue;
          logger.info('Approval waiting for the Board', {
            slug,
            approval: id,
            from: handle(approval.requester),
            summary: approval.summary,
          });
        }
      });
    });
    const git = this.#options.git;
    const refusal = () => boardRefusal(runner.state, office, slug);
    const wiki = new WikiMirror({
      slug,
      dir,
      stateDir: companyPaths(this.#options.companiesDir, slug).stateDir,
      ledger: opened.ledger,
      runner,
      logger,
      boardRefusal: refusal,
      ...(git
        ? {
            commit: (paths, message, author, event) =>
              this.#commit(company, message, event, author, paths),
          }
        : {}),
    });
    const files = new FilesMirror({
      slug,
      company: opened.company,
      dir,
      stateDir: companyPaths(this.#options.companiesDir, slug).stateDir,
      ledger: opened.ledger,
      runner,
      logger,
      definition: () => company.definition,
      queue: (task) => this.#queueFiles(company, task),
      reload: () => this.#reloadDefinition(company, 'The company files are invalid'),
      boardRefusal: refusal,
      ...(git
        ? {
            commit: (paths, message, author, event) =>
              this.#commit(company, message, event, author, paths),
          }
        : {}),
    });
    const company: HostedCompany = {
      id: opened.company,
      slug,
      dir,
      store,
      ledger: opened.ledger,
      directory: opened.directory,
      runner,
      unfollow: () => {
        unwatch();
        unfollow();
      },
      scheduler,
      search,
      embedder: new SearchEmbedder({ slug, search, runner, ledger: opened.ledger, logger }),
      wiki,
      files,
      definition,
      definitionProblem: null,
      head: (await git?.head(dir)) ?? null,
      lastSynced: new Map(),
      presence,
      isAway: (id) =>
        presence.isAway(
          id,
          this.#options.clock.now(),
          placementSettings(company.definition.config).awayMinutes * 60_000,
        ),
      now: () => this.#options.clock.now(),
      overseer: new Overseer(),
      companyKey: null,
      sync: null,
      boardRefusal: refusal,
    };
    this.#companies.set(slug, company);
    this.#startOverseer();
    return company;
  }

  #startOverseer(): void {
    if (this.#overseerTimer) return;
    this.#overseerTimer = setInterval(() => {
      for (const company of this.#companies.values()) void this.#oversee(company);
    }, OVERSEER_INTERVAL_MS);
    this.#overseerTimer.unref();
  }

  /** Runs the Overseer for a company now, and returns what it recorded (ADR-0031). */
  async oversee(slug: string): Promise<SignedEvent[]> {
    return this.#oversee(this.require(slug));
  }

  /**
   * Reports offices that went away and moves their agents when this office should (ADR-0031):
   * after each sync round and once a minute.
   */
  async #oversee(company: HostedCompany): Promise<SignedEvent[]> {
    if (this.#overseeing.has(company.slug) || !this.#companies.has(company.slug)) return [];
    this.#overseeing.add(company.slug);
    try {
      await company.runner.idle();
      const { drafts } = company.overseer.review(await this.#overseerInput(company));
      if (drafts.length === 0) return [];
      const recorded = await company.ledger.append([...drafts]);
      await company.runner.idle();
      this.#options.logger.info('The Overseer recorded entries', {
        slug: company.slug,
        entries: drafts.map((draft) => `${draft.type} ${draft.subject ?? ''}`.trim()),
      });
      return recorded;
    } catch (error) {
      this.#options.logger.warn('The Overseer could not record its entries', {
        slug: company.slug,
        error: (error as Error).message,
      });
      return [];
    } finally {
      this.#overseeing.delete(company.slug);
    }
  }

  async #overseerInput(company: HostedCompany): Promise<OverseerInput> {
    const observed = await this.#observation(company);
    const { state } = company.runner;
    return overseerInputOf(state, company.definition, this.officeId, observed, observed.now);
  }

  /** What this office observes of a company's other offices, now (ADR-0031). */
  async #observation(company: HostedCompany): Promise<OfficeObservation & { now: number }> {
    const forks = await company.ledger.forks();
    const now = this.#options.clock.now();
    return {
      now,
      away: company.isAway,
      forked: (office) => forks.has(office),
      lastHeard: (office) => company.presence.lastHeard(office, now),
    };
  }

  /**
   * Refuses the entries other offices would not count (ADR-0030), from when the company is hosted;
   * founding and opening it come first. Below the company's protocol floor an office writes only
   * `office.advertised`, and only an office that can act for the Board writes the Board's entries.
   */
  #writeGate(): {
    hosted: HostedCompany | null;
    authorize: (drafts: readonly EventDraft[]) => void;
  } {
    const gate = {
      hosted: null as HostedCompany | null,
      authorize: (drafts: readonly EventDraft[]) => {
        if (!gate.hosted) return;
        const below = floorRefusal(gate.hosted.runner.state, this.#options.office);
        if (below && drafts.some((draft) => draft.type !== EVENT_TYPES.officeAdvertised)) {
          throw new ApiError('forbidden', below);
        }
        const board = drafts.filter(needsBoardSignature);
        // An adoption is how an office comes to act for the Board; the projection judges it.
        if (board.every(isAdoption)) return;
        const refusal = gate.hosted.boardRefusal();
        if (refusal) throw new ApiError('forbidden', refusal);
      },
    };
    return gate;
  }
}

/**
 * Why this office cannot act for the Board of a company, or null if it can (ADR-0030): its Board
 * key must be enrolled, for it. A company made before Board keys must adopt them first.
 */
export function boardRefusal(state: CompanyModel, office: Office, slug: string): string | null {
  if (!state.company) return null;
  const below = floorRefusal(state, office);
  if (below) return below;
  const { boardSince, foundingOffice } = state.company;
  if (!boardSince) {
    const adopt = `This company was made before Board keys; adopt them with \`directorate board adopt ${slug}\``;
    return foundingOffice === office.keys.officeId
      ? adopt
      : `${adopt} at the office that founded it, ${state.offices[foundingOffice]?.name ?? foundingOffice}`;
  }
  const device = state.boards[office.boardKeys.publicKey];
  if (device?.status === 'enrolled' && device.office === office.keys.officeId) return null;
  return `This office cannot act for the Board; grant it with \`directorate board grant ${slug} ${office.keys.officeId}\` at an office that can`;
}

/**
 * Why this office only reads a company, its protocol floor being above the protocol it speaks
 * (ADR-0030); null when it may write.
 */
export function floorRefusal(state: CompanyModel, office: Office): string | null {
  const floor = state.company?.floor ?? null;
  return floor !== null && floor > office.protocol ? needsProtocol(floor) : null;
}

function needsProtocol(floor: number): string {
  return `This company needs Directorate protocol ${floor}; upgrade this office`;
}

/** Why this office cannot adopt Board keys for a company made before them; null if it can. */
export function adoptionRefusal(state: CompanyModel, office: Office): string | null {
  const company = state.company;
  if (!company) return 'The company has not been founded';
  if (company.boardSince) return 'The company already has Board keys';
  if (company.foundingOffice !== office.keys.officeId) return ADOPT_FIRST;
  if (state.offices[company.foundingOffice]?.status !== 'enrolled') {
    return 'The office that founded this company was removed, so no office can adopt Board keys for it; found a new company';
  }
  return null;
}

/** The unsigned Board decisions that count in this office's history, by office, this one first. */
async function unsignedDecisions(
  company: HostedCompany,
  self: string,
): Promise<BoardAdoptionOffice[]> {
  const state = company.runner.state;
  const rejected = new Set(state.rejected.map((r) => r.id));
  const offices = new Map<string, BoardAdoptionOffice>();
  for (let after: SignedEvent | null = null; ; ) {
    const page: SignedEvent[] = await company.store.readOrdered(after, 1000);
    for (const event of page) {
      if (!needsBoardSignature(event) || rejected.has(event.id)) continue;
      if (event.type === EVENT_TYPES.companyCreated) continue;
      let office = offices.get(event.office);
      if (!office) {
        office = {
          office: event.office,
          name: state.offices[event.office]?.name ?? event.office,
          self: event.office === self,
          count: 0,
          decisions: [],
        };
        offices.set(event.office, office);
      }
      office.count++;
      if (office.decisions.length < BOARD_ADOPTION_SHOWN) {
        office.decisions.push({
          id: event.id,
          type: event.type,
          actor: event.actor,
          subject: event.subject,
          at: new Date(event.ts).toISOString(),
        });
      }
    }
    if (page.length < 1000) break;
    after = page.at(-1) as SignedEvent;
  }
  return [...offices.values()].sort(
    (a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name),
  );
}

/** Whether a draft adopts Board keys in a company made before them (ADR-0030). */
function isAdoption(draft: EventDraft): boolean {
  const payload = draft.payload as { adoption?: unknown } | null;
  return draft.type === EVENT_TYPES.boardEnrolled && !!payload && payload.adoption !== undefined;
}

/** The offices that can act for the Board, and what waits for this one to (ADR-0030). */
export function boardView(company: HostedCompany, office: Office): BoardView {
  const state = company.runner.state;
  return {
    keyed: !!state.company?.boardSince,
    refusal: company.boardRefusal(),
    devices: Object.values(state.boards).map((board) => ({
      key: board.key,
      office: board.office,
      officeName: state.offices[board.office]?.name ?? board.name,
      status: board.status,
      self: board.key === office.boardKeys.publicKey,
      enrolledBy: board.enrolledBy,
      removedBy: board.removedBy,
    })),
    waiting: waitingForBoard(company),
  };
}

function waitingForBoard(company: HostedCompany): string[] {
  return [...company.files.waiting(), ...company.wiki.waiting()].sort();
}

/** The public key of an office enrolled in the company, for checking its mesh messages. */
export function enrolledKey(company: HostedCompany): (office: string) => string | undefined {
  return (office) => {
    const record = company.runner.state.offices[office];
    return record?.status === 'enrolled' ? record.publicKey : undefined;
  };
}

export function summarize(company: HostedCompany): CompanySummary {
  const state = company.runner.state;
  const profile = state.company;
  return {
    id: company.id,
    slug: company.slug,
    name: profile?.name ?? company.definition.config.name,
    template: profile?.template ?? company.definition.config.template,
    autonomy: profile?.autonomy ?? company.definition.config.autonomy,
    createdAt: new Date(profile?.createdAt ?? 0).toISOString(),
    offices: Object.values(state.offices).filter((o) => o.status === 'enrolled').length,
    events: company.runner.applied,
  };
}

export function describe(company: HostedCompany): CompanyDetail {
  const state = company.runner.state;
  const index = orgIndex(company);
  return {
    ...summarize(company),
    foundingOffice: state.company?.foundingOffice ?? '',
    officeList: Object.values(state.offices).map((o) => ({
      id: o.id,
      name: o.name,
      status: o.status,
    })),
    departments: company.definition.departments.map(({ config: d }) => ({
      id: d.id,
      name: d.name,
      head: d.head,
      sponsor: d.sponsor,
      reviewGate: d.review_gate !== null,
    })),
    agents: index.agents.map((entry) => agentSummary(company, entry)),
    orgProblems: [...index.problems],
    rejected: state.rejected.length,
    repo: { path: company.dir, head: company.head },
    approvalsWaiting: approvalsWaiting(company),
    definitionProblem: company.definitionProblem,
    conflicts: conflictCounts(company),
    boardRefusal: company.boardRefusal(),
    waitingForBoard: waitingForBoard(company),
  };
}

/** The ledger's org joined with the agent files (ADR-0023). */
export function orgIndex(company: HostedCompany): OrgIndex {
  return buildOrgIndex(company.definition, company.runner.state.org);
}

/** Finds a hired agent by id or handle (a leading `@` is allowed). */
export function findAgent(company: HostedCompany, ref: string): OrgIndexEntry {
  const key = ref.startsWith('@') ? ref.slice(1) : ref;
  const org = company.runner.state.org;
  const id = AGENT_ID_REGEX.test(key) ? key : org.handles[key];
  const entry = id === undefined ? undefined : orgIndex(company).agents.find((a) => a.id === id);
  if (!entry) throw new ApiError('not_found', `No agent "${ref}" in ${company.slug}`);
  return entry;
}

export function agentSummary(company: HostedCompany, entry: OrgIndexEntry): AgentSummary {
  return {
    id: entry.id,
    handle: entry.handle,
    name: entry.name,
    role: entry.role,
    tier: entry.tier,
    department: entry.department,
    reportsTo: entry.reportsTo,
    model: entry.model,
    status: entry.status,
    homeOffice: entry.homeOffice,
    homeOfficeName: company.runner.state.offices[entry.homeOffice]?.name ?? entry.homeOffice,
    awake: company.runner.state.wakes.active[entry.id] !== undefined,
  };
}

/** What this office observes of a company's offices, beyond its ledger, for placing agents (ADR-0031). */
async function observed(company: HostedCompany): Promise<Omit<PlacementView, 'state'>> {
  const forks = await company.ledger.forks();
  return { forked: (office) => forks.has(office), away: company.isAway };
}

/** An agent as placement sees it. */
export function placementSubject(entry: OrgIndexEntry): PlacementSubject {
  return { id: entry.id, handle: entry.handle, model: entry.model, placement: entry.placement };
}

export async function agentDetail(
  company: HostedCompany,
  entry: OrgIndexEntry,
): Promise<AgentDetail> {
  const fits = eligibility(
    { state: company.runner.state, ...(await observed(company)) },
    placementSubject(entry),
  );
  const activity = company.runner.state.wakes.agents[entry.id];
  const ref = (actor: string): ActorRef => {
    const handle = company.runner.state.org.agents[actor]?.handle;
    return { id: actor, name: handle ? `@${handle}` : actor };
  };
  return {
    ...agentSummary(company, entry),
    source: entry.source,
    hiredBy: entry.hiredBy,
    hirer: ref(entry.hirer),
    buddy: entry.buddy ? ref(entry.buddy) : null,
    reason: entry.reason,
    statusChange: entry.statusChange
      ? {
          entry: entry.statusChange.entry,
          status: entry.statusChange.status,
          note: entry.statusChange.note,
          successor: entry.statusChange.successor ? ref(entry.statusChange.successor) : null,
          at: new Date(entry.statusChange.at).toISOString(),
        }
      : null,
    tools: [...entry.tools],
    skills: [...entry.skills],
    definitionPath: entry.definitionPath,
    persona: entry.persona,
    placement: entry.placement,
    offices: fits.map((fit) => ({
      id: fit.office,
      name: fit.name,
      eligible: fit.eligible,
      reasons: [...fit.reasons],
    })),
    activity: {
      wakes: activity?.wakes ?? 0,
      modelCalls: activity?.modelCalls ?? 0,
      inputTokens: activity?.inputTokens ?? 0,
      outputTokens: activity?.outputTokens ?? 0,
      lastWokeAt: activity?.lastWokeAt ? new Date(activity.lastWokeAt).toISOString() : null,
      lastOutcome: activity?.lastOutcome ?? null,
    },
  };
}

/** The API error for a request the company's rules refuse. */
export function refusal(reason: string): ApiError {
  if (/^There is no/.test(reason)) return new ApiError('not_found', reason);
  if (/already|taken|not paused|was offboarded|cannot be offboarded yet/.test(reason)) {
    return new ApiError('conflict', reason);
  }
  return new ApiError('bad_request', reason);
}

/** Writes a new company repo. The folder must not exist yet; it is removed again if writing fails. */
export async function writeCompanyRepo(
  dir: string,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  await mkdir(dirname(dir), { recursive: true });
  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ApiError('conflict', 'The company folder already exists', { path: dir });
    }
    throw error;
  }
  try {
    const root = normalize(dir) + sep;
    const all = new Map(files);
    if (!all.has('.gitignore')) all.set('.gitignore', GITIGNORE);
    for (const [path, text] of all) {
      const full = normalize(join(dir, path));
      if (!full.startsWith(root) || path.split('/').some((part) => part === '..' || part === '')) {
        throw new Error(`Refusing to write outside the company folder: ${path}`);
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, text, { flag: 'wx' });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Reads a company repo's files, leaving out runtime state and git internals. */
export function readCompanyRepo(dir: string): Promise<Map<string, string>> {
  return readTree(dir, (path) => STATE_DIRS.has(path.split('/')[0] ?? ''));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Saves the company files a definition loaded from, so the company can open on them later. */
async function saveDefinition(stateDir: string, files: ReadonlyMap<string, string>): Promise<void> {
  const covered = [...files].filter(([path]) => companyFilePathProblem(path) === null);
  const path = join(stateDir, DEFINITION_SNAPSHOT);
  await mkdir(stateDir, { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify({ schema: 1, files: Object.fromEntries(covered) }));
  await rename(`${path}.tmp`, path);
}

async function readDefinition(stateDir: string): Promise<Map<string, string> | null> {
  try {
    const saved = JSON.parse(await readFile(join(stateDir, DEFINITION_SNAPSHOT), 'utf8')) as {
      files?: Record<string, string>;
    };
    return new Map(Object.entries(saved.files ?? {}));
  } catch {
    return null;
  }
}
