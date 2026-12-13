/**
 * 🔎 catalog — a armadura das chamadas de catálogo, e o veredito da credencial
 *
 * Os dois adapters listam modelos do mesmo jeito: `GET` numa rota do provedor,
 * com a credencial no cabeçalho dele. O que muda é a rota, o cabeçalho e a
 * forma da resposta — e é só isso que cada adapter escreve.
 *
 * ⛔ A ARMADURA É DAQUI, e vale para os dois: endereço montado por nós,
 * cabeçalho fixo, **prazo**, `redirect: 'error'`, leitura limitada e paginação
 * limitada. Sem prazo, uma chamada de teste pendura a requisição de quem
 * clicou; sem limite de leitura, um corpo enorme derruba o processo; sem
 * `redirect: 'error'`, um 302 manda a CREDENCIAL para outro domínio.
 *
 * ⛔ E A FALHA É TIPADA: `invalid` quando o provedor recusou a credencial,
 * `unreachable` para todo o resto. É o que deixa a tela dizer "troque a chave"
 * ou "o provedor não respondeu" em vez de "falhou".
 */

import type {
  ICatalogRequest,
  IModelInfo,
  IProviderAdapter,
  IProviderFailure,
  TCredentialCheck,
} from '../core/types';

// ============== CONSTANTS ==============

/** Prazo de uma chamada de catálogo. Quem clicou está olhando a tela. */
export const CATALOG_TIMEOUT_MS = 10_000;

/** Teto do corpo lido, em bytes. Catálogo é lista curta; mais que isso é defeito. */
export const CATALOG_MAX_BYTES = 512 * 1024;

/** Páginas no máximo. Paginação sem teto é laço infinito com a chave de alguém. */
export const CATALOG_MAX_PAGES = 10;

/**
 * Os status que dizem "a credencial não serve".
 *
 * ⚠️ `403` ENTRA JUNTO: há provedor que devolve "proibido" para chave de
 * projeto sem escopo — e para quem administra isso é o mesmo problema que o
 * `401`, com o mesmo conserto.
 */
const CREDENTIAL_REJECTED = new Set([401, 403]);

// ============== ERRORS ==============

/**
 * O provedor recusou, e a razão já vem decidida.
 *
 * Erro, e não valor de retorno, porque atravessa a paginação: no meio do laço
 * não há onde devolver meia lista.
 */
export class ProviderCatalogError extends Error {
  override readonly name = 'ProviderCatalogError';
  readonly failure: IProviderFailure;

  constructor(failure: IProviderFailure) {
    super(`Provider catalog call failed: ${failure.reason}`
      + (failure.httpStatus === undefined ? '' : ` (HTTP ${failure.httpStatus})`));
    this.failure = failure;
  }
}

// ============== HELPERS ==============

/** O endereço sem barra sobrando, com o caminho do catálogo. */
export function catalogUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * Uma ida ao catálogo, com a armadura inteira.
 *
 * ⚠️ O CORPO VOLTA COMO TEXTO E É CONVERTIDO AQUI: ler por `response.json()`
 * entregaria o parse ao runtime sem teto de tamanho.
 */
export async function fetchCatalog(
  url: string,
  headers: Record<string, string>,
): Promise<unknown> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CATALOG_TIMEOUT_MS);

  let response: Response;

  try {
    response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: abort.signal,
    });
  } catch {
    /* Prazo estourado, DNS, TLS, redirecionamento: nada disso é a credencial. */
    throw new ProviderCatalogError({ reason: 'unreachable' });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new ProviderCatalogError({
      reason: CREDENTIAL_REJECTED.has(response.status) ? 'invalid' : 'unreachable',
      httpStatus: response.status,
    });
  }

  const text = await response.text();

  if (text.length > CATALOG_MAX_BYTES) {
    throw new ProviderCatalogError({ reason: 'unreachable', httpStatus: response.status });
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderCatalogError({ reason: 'unreachable', httpStatus: response.status });
  }
}

// ============== O VEREDITO ==============

/**
 * A credencial serve?
 *
 * ⚠️ PELO CATÁLOGO QUANDO HÁ, pelo chat mínimo quando não há — e a resposta diz
 * por qual dos dois passou, porque as garantias são diferentes: o catálogo
 * prova a credencial sozinha; o chat prova credencial E modelo juntos, e custa
 * token.
 *
 * ⛔ O CHAT DE TESTE PEDE UM TOKEN: é o menor pedido que ainda prova o caminho
 * inteiro. Pedir mais queimaria orçamento de quem só clicou "testar".
 */
export async function checkCredential(
  adapter: IProviderAdapter,
  request: ICatalogRequest & { model?: string },
): Promise<TCredentialCheck> {
  if (adapter.listModels !== undefined) {
    try {
      const models = await adapter.listModels(request);

      return { ok: true, models, probedBy: 'catalog' };
    } catch (error) {
      if (error instanceof ProviderCatalogError) {
        return { ok: false, ...error.failure };
      }

      return { ok: false, reason: 'unreachable' };
    }
  }

  if (request.model === undefined || request.model === '') {
    return { ok: false, reason: 'unreachable' };
  }

  try {
    await adapter.chat({
      model: request.model,
      system: 'Responda apenas: ok',
      messages: [{ role: 'user', content: 'ok' }],
      tools: [],
      maxTokens: 1,
      apiKey: request.apiKey,
      ...(request.baseUrl === undefined ? {} : { baseUrl: request.baseUrl }),
    });

    return { ok: true, models: [], probedBy: 'chat' };
  } catch (error) {
    const status = (error as { status?: number }).status;

    return {
      ok: false,
      reason: status !== undefined && CREDENTIAL_REJECTED.has(status) ? 'invalid' : 'unreachable',
      ...(status === undefined ? {} : { httpStatus: status }),
    };
  }
}

/** Mapeia a lista crua para a forma neutra, descartando o que não tem `id`. */
export function toModelInfo(
  rows: readonly unknown[],
  read: (row: Record<string, unknown>) => { id?: unknown; displayName?: unknown },
): IModelInfo[] {
  const models: IModelInfo[] = [];

  for (const row of rows) {
    if (typeof row !== 'object' || row === null) {
      continue;
    }

    const { id, displayName } = read(row as Record<string, unknown>);

    if (typeof id === 'string' && id !== '') {
      models.push({ id, displayName: typeof displayName === 'string' && displayName !== '' ? displayName : id });
    }
  }

  return models;
}
