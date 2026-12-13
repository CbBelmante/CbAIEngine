/**
 * 🧪 O catálogo do provedor, e o veredito sobre uma credencial
 *
 * Os defeitos travados aqui.
 *
 * O primeiro, e o que mais dói: **"falhou" como única resposta**. Chave
 * recusada e provedor fora do ar pedem consertos opostos — trocar a chave ou
 * esperar —, e uma razão só manda quem administra trocar uma chave boa.
 *
 * O segundo: a chamada sem armadura. Sem prazo, o clique pendura a requisição;
 * sem teto de leitura, um corpo enorme derruba o processo; sem
 * `redirect: 'error'`, um 302 do provedor manda a CREDENCIAL para outro
 * domínio; sem teto de páginas, um `has_more` que nunca fecha vira laço
 * infinito carregando a chave de alguém.
 *
 * O terceiro: o corpo cru do provedor virando contrato. O que sai daqui é
 * `{ id, displayName }`; um campo renomeado lá dentro não pode quebrar a tela.
 *
 * O quarto: o teste gastar token sem precisar. Onde há catálogo, a credencial
 * se prova de graça — e a resposta diz por qual caminho passou, porque as
 * garantias são diferentes.
 *
 * Mutantes cobertos, todos mortos:
 *   X1 o 401 deixa de virar `invalid`
 *   X2 o 403 deixa de virar `invalid`
 *   X3 o 500 passa a virar `invalid`
 *   X4 o prazo some
 *   X5 o `redirect: 'error'` some
 *   X6 o teto de páginas some
 *   X7 o teto de bytes some
 *   X8 o veredito deixa de cair para o chat quando não há catálogo
 *   X9 a linha sem `id` entra na lista
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { anthropicAdapter } from '../src/providers/anthropic';
import {
  CATALOG_MAX_PAGES,
  checkCredential,
  ProviderCatalogError,
} from '../src/providers/catalog';
import { openaiCompatibleAdapter } from '../src/providers/openaiCompatible';

import type { IProviderAdapter } from '../src/core/types';

// ============== DUBLÊS ==============

const BASE = 'https://provedor.exemplo';

interface ICall {
  url: string;
  init: RequestInit;
}

const calls: ICall[] = [];

/** Uma resposta de `fetch`, com o corpo e o estado que o caso precisa. */
function reply(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });

    return Promise.resolve(handler(url, init));
  });
}

beforeEach(() => {
  calls.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ============== A ARMADURA ==============

describe('a chamada de catálogo vai armada', () => {
  it('não segue redirecionamento, e leva prazo', async () => {
    stubFetch(() => reply({ data: [] }));

    await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE });

    /* ⛔ `redirect: 'error'` É O QUE IMPEDE A CREDENCIAL DE VIAJAR: um 302 do
       provedor levaria o cabeçalho com a chave para outro domínio. */
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.signal).toBeDefined();
  });

  it('a credencial vai no cabeçalho, e nunca na URL', async () => {
    stubFetch(() => reply({ data: [] }));

    await anthropicAdapter.listModels?.({ apiKey: 'sk-secreta', baseUrl: BASE });

    expect(calls[0]?.url).not.toContain('sk-secreta');
    expect(JSON.stringify(calls[0]?.init.headers)).toContain('sk-secreta');
  });

  /** ⛔ 401 e 403 são a CREDENCIAL; o resto é o provedor. */
  it.each([[401], [403]])('o status %i diz que a credencial não serve', async (status) => {
    stubFetch(() => reply('não autorizado', status));

    await expect(anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .rejects.toMatchObject({ failure: { reason: 'invalid', httpStatus: status } });
  });

  it.each([[500], [502], [429]])('o status %i diz que o provedor não respondeu', async (status) => {
    stubFetch(() => reply('erro', status));

    await expect(anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .rejects.toMatchObject({ failure: { reason: 'unreachable', httpStatus: status } });
  });

  it('rede caída é `unreachable`, e não credencial inválida', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('ECONNREFUSED')));

    await expect(anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .rejects.toMatchObject({ failure: { reason: 'unreachable' } });
  });

  /** ⛔ Corpo que não é JSON não vira lista vazia: vira falha declarada. */
  it('corpo ilegível é falha, e não catálogo vazio', async () => {
    stubFetch(() => reply('<html>erro</html>'));

    await expect(anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .rejects.toBeInstanceOf(ProviderCatalogError);
  });

  /**
   * ⛔ CORPO GIGANTE É RECUSADO ANTES DE VIRAR OBJETO — e o corpo deste caso é
   * JSON VÁLIDO de propósito: com JSON quebrado, a recusa poderia vir do
   * `parse` em vez do teto, e o caso passaria sem medir o teto. Medido: foi o
   * que aconteceu na primeira versão.
   */
  it('corpo acima do teto é recusado, mesmo sendo JSON válido', async () => {
    const enorme = { data: [{ id: 'm1', display_name: 'n'.repeat(600 * 1024) }] };

    stubFetch(() => reply(enorme));

    await expect(anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .rejects.toBeInstanceOf(ProviderCatalogError);
  });

  /**
   * ⛔ O TETO DE PÁGINAS É O QUE IMPEDE O LAÇO INFINITO: um provedor que sempre
   * responde `has_more` levaria a credencial de ida e volta para sempre.
   */
  it('a paginação tem teto', async () => {
    stubFetch(() => reply({ data: [{ id: 'm1' }], has_more: true, last_id: 'm1' }));

    const models = await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE });

    expect(calls).toHaveLength(CATALOG_MAX_PAGES);
    expect(models).toHaveLength(CATALOG_MAX_PAGES);
  });

  it('a paginação para quando o provedor diz que acabou', async () => {
    let page = 0;

    stubFetch(() => {
      page += 1;

      return page === 1
        ? reply({ data: [{ id: 'm1' }], has_more: true, last_id: 'm1' })
        : reply({ data: [{ id: 'm2' }], has_more: false });
    });

    const models = await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE });

    expect(calls).toHaveLength(2);
    expect(models?.map((model) => model.id)).toEqual(['m1', 'm2']);
    expect(calls[1]?.url).toContain('after_id=m1');
  });
});

// ============== O QUE SAI DAQUI ==============

describe('o catálogo sai mapeado, nunca cru', () => {
  it('cada modelo vira id e nome de exibição', async () => {
    stubFetch(() => reply({ data: [{ id: 'm1', display_name: 'Modelo 1', extra: 'ignorado' }] }));

    const models = await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE });

    expect(models).toEqual([{ id: 'm1', displayName: 'Modelo 1' }]);
  });

  /** ⚠️ Sem nome de exibição, o id serve: a tela precisa de algo para mostrar. */
  it('sem nome de exibição, o id ocupa o lugar', async () => {
    stubFetch(() => reply({ data: [{ id: 'm1' }] }));

    expect(await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .toEqual([{ id: 'm1', displayName: 'm1' }]);
  });

  /** ⛔ Linha sem `id` não entra: modelo sem identificador não se escolhe. */
  it('a linha sem id é descartada', async () => {
    stubFetch(() => reply({ data: [{ id: 'm1' }, { display_name: 'sem id' }, null, 'texto'] }));

    expect(await anthropicAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE }))
      .toEqual([{ id: 'm1', displayName: 'm1' }]);
  });

  it('o protocolo aberto lê a lista do campo dele', async () => {
    stubFetch(() => reply({ data: [{ id: 'llama', name: 'Llama' }] }));

    const models = await openaiCompatibleAdapter.listModels?.({ apiKey: 'k', baseUrl: BASE });

    expect(models).toEqual([{ id: 'llama', displayName: 'Llama' }]);
    expect(calls[0]?.url).toBe(`${BASE}/models`);
  });
});

// ============== O VEREDITO ==============

describe('o veredito diz se a credencial serve, e por qual caminho', () => {
  it('com catálogo, responde pelo catálogo — e sem gastar chamada de chat', async () => {
    stubFetch(() => reply({ data: [{ id: 'm1' }] }));

    const verdict = await checkCredential(anthropicAdapter, { apiKey: 'k', baseUrl: BASE });

    expect(verdict).toEqual({
      ok: true,
      models: [{ id: 'm1', displayName: 'm1' }],
      probedBy: 'catalog',
    });
  });

  it('a recusa do catálogo vira o veredito, com a razão', async () => {
    stubFetch(() => reply('não', 401));

    expect(await checkCredential(anthropicAdapter, { apiKey: 'k', baseUrl: BASE }))
      .toEqual({ ok: false, reason: 'invalid', httpStatus: 401 });
  });

  /**
   * ⛔ SEM CATÁLOGO, O CHAT MÍNIMO RESPONDE — e é por isso que o veredito diz
   * por qual caminho passou: o chat prova credencial E modelo juntos, e custa
   * token; o catálogo prova a credencial sozinha, de graça.
   */
  it('sem catálogo, cai para um chat de um token', async () => {
    const semCatalogo: IProviderAdapter = {
      chat: vi.fn(() => Promise.resolve({
        text: 'ok',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      })) as unknown as IProviderAdapter['chat'],
    };

    const verdict = await checkCredential(semCatalogo, {
      apiKey: 'k',
      baseUrl: BASE,
      model: 'um-modelo',
    });

    expect(verdict).toEqual({ ok: true, models: [], probedBy: 'chat' });
    expect(semCatalogo.chat).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 1 }));
  });

  it('sem catálogo e sem modelo, não há o que provar', async () => {
    const semCatalogo: IProviderAdapter = { chat: vi.fn() as unknown as IProviderAdapter['chat'] };

    expect(await checkCredential(semCatalogo, { apiKey: 'k', baseUrl: BASE }))
      .toEqual({ ok: false, reason: 'unreachable' });
    expect(semCatalogo.chat).not.toHaveBeenCalled();
  });

  /** ⛔ O 401 do chat também é a credencial, e não "provedor fora do ar". */
  it('o chat recusado por credencial vira `invalid`', async () => {
    const semCatalogo: IProviderAdapter = {
      chat: vi.fn(() => Promise.reject(Object.assign(new Error('401'), { status: 401 }))) as unknown as IProviderAdapter['chat'],
    };

    expect(await checkCredential(semCatalogo, { apiKey: 'k', baseUrl: BASE, model: 'm' }))
      .toEqual({ ok: false, reason: 'invalid', httpStatus: 401 });
  });
});
