/**
 * Testes — a execução de uma tool call, sem caminho de exceção
 *
 * ⛔ QUAL DEFEITO ESTES CASOS PREVINEM. O `toolRunner` promete que NADA aqui
 * lança: tool inexistente, negada por `allowedWhen` ou com handler quebrado
 * viram tool result de erro que volta ao modelo, que então responde com jeito
 * em vez de o run morrer com exceção opaca. Promessa de "não lança" é a que
 * mais fácil se perde num conserto, porque quebrá-la não aparece em teste
 * nenhum — aparece em produção, no run de alguém, como falha sem explicação.
 *
 * ⚠️ E DUAS SUTILEZAS QUE SÓ CAEM AQUI: o handler NÃO pode viajar na definição
 * que vai ao modelo, e o `resultChars` conta o texto TRUNCADO, porque é esse
 * que vira prompt token na volta seguinte.
 */

import { describe, expect, it, vi } from 'vitest';

import {
  buildToolDefs,
  executeToolCall,
  OUTPUT_TOOL_NAME,
  TOOL_ERROR_MESSAGE_PREFIX,
  TOOL_NOT_ALLOWED_FALLBACK,
  TOOL_RESULT_MAX_CHARS,
  UNKNOWN_TOOL_MESSAGE_PREFIX,
} from '../src/index';

import type {
  IAgentConfig,
  IAgentHooks,
  IToolContext,
  IToolDef,
  IToolOutput,
  NToolCall,
} from '../src/index';

// ============== MOLDES ==============

function toolOf(over: Partial<IToolDef> = {}): IToolDef {
  return {
    name: 'readChart',
    description: 'Lê a tabela',
    schema: { type: 'object', properties: {} },
    category: 'read',
    handler: () => Promise.resolve({ content: 'a tabela' }),
    ...over,
  };
}

function configOf(over: Partial<IAgentConfig> = {}): IAgentConfig {
  return { model: 'm1', systemPrompt: 'responda', tools: [toolOf()], ...over };
}

const CONTEXT = { userId: 'u1' } as unknown as IToolContext;

function callOf(over: Partial<NToolCall> = {}): NToolCall {
  return { id: 'tc-1', name: 'readChart', args: { a: 1 }, ...over };
}

/** Os ganchos, registrando a ordem numa lista só — ordem só se prova assim. */
function spyHooks(): { hooks: IAgentHooks; calls: string[]; errors: unknown[] } {
  const calls: string[] = [];
  const errors: unknown[] = [];

  return {
    calls,
    errors,
    hooks: {
      onToolCall: (tool) => {
        calls.push(`call:${tool}`);
      },
      onToolResult: (tool, result: IToolOutput) => {
        calls.push(`result:${tool}:${result.isError === true ? 'erro' : 'ok'}`);
      },
      onError: (err, phase) => {
        calls.push(`error:${phase}`);
        errors.push(err);
      },
    },
  };
}

// ============== O QUE VAI AO MODELO ==============

describe('a definição que desce ao modelo não leva o handler', () => {
  /**
   * ⛔ O CASO QUE PRENDE O VAZAMENTO. `NToolDef` é `Pick<IToolDef, 'name' |
   * 'description' | 'schema'>`, mas trocar a construção explícita por
   * `{ ...def }` PASSA no compilador — espalhamento não sofre conferência de
   * propriedade excedente. Em tempo de execução o `handler`, o `allowedWhen` e
   * o `category` iriam no corpo da requisição ao provedor: função serializada
   * como nada, e metadado interno virando parte do contrato dele.
   */
  it('só nome, descrição e schema atravessam', () => {
    const [def] = buildToolDefs(configOf());

    expect(Object.keys(def!).sort()).toEqual(['description', 'name', 'schema']);
    expect(def).not.toHaveProperty('handler');
    expect(def).not.toHaveProperty('allowedWhen');
    expect(def).not.toHaveProperty('category');
  });

  it('sem tools, lista vazia — e não erro', () => {
    expect(buildToolDefs(configOf({ tools: undefined }))).toEqual([]);
  });

  /** ⚠️ A ferramenta de saída entra DEPOIS das declaradas, e só com schema. */
  it('o schema de saída acrescenta a ferramenta dele, no fim', () => {
    const comSchema = buildToolDefs(configOf({ outputSchema: { type: 'object' } }));

    expect(comSchema.map((d) => d.name)).toEqual(['readChart', OUTPUT_TOOL_NAME]);
    expect(buildToolDefs(configOf()).map((d) => d.name)).toEqual(['readChart']);
  });

  it('só o schema de saída, sem tool declarada, dá uma só', () => {
    const defs = buildToolDefs(configOf({ tools: [], outputSchema: { type: 'object' } }));

    expect(defs.map((d) => d.name)).toEqual([OUTPUT_TOOL_NAME]);
  });
});

// ============== O CAMINHO QUE DÁ CERTO ==============

describe('a execução devolve o texto e o registro dela', () => {
  it('o handler recebe os argumentos e o contexto', async () => {
    const handler = vi.fn(() => Promise.resolve({ content: 'a tabela' }));
    const config = configOf({ tools: [toolOf({ handler })] });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(handler).toHaveBeenCalledWith({ a: 1 }, CONTEXT);
    expect(done.content).toBe('a tabela');
    expect(done.record.name).toBe('readChart');
    expect(done.record.isError).toBe(false);
    expect(done.record.resultChars).toBe('a tabela'.length);
    expect(done.record.durationMs).toBeGreaterThanOrEqual(0);
  });

  /**
   * ⛔ `isError` É COMPARAÇÃO ESTRITA COM `true`, e tem de continuar sendo:
   * handler que devolve só `{ content }` não declarou erro, e tratar ausência
   * como verdadeiro marcaria toda execução boa como falha no registro.
   */
  it('handler que não fala de erro não é erro', async () => {
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.resolve({ content: 'ok' } as IToolOutput) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.record.isError).toBe(false);
  });

  it('handler que declara erro é erro, mesmo com texto', async () => {
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.resolve({ content: 'sem candidato', isError: true }) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.record.isError).toBe(true);
    expect(done.content).toBe('sem candidato');
  });
});

// ============== OS TRÊS CAMINHOS QUE NÃO LANÇAM ==============

describe('nada lança: as três falhas voltam como resultado ao modelo', () => {
  it('tool inexistente volta como erro nomeando qual', async () => {
    const done = await executeToolCall({
      call: callOf({ name: 'naoExiste' }),
      config: configOf(),
      toolContext: CONTEXT,
    });

    expect(done.content).toBe(`${UNKNOWN_TOOL_MESSAGE_PREFIX} naoExiste`);
    expect(done.record.isError).toBe(true);
  });

  it('negada volta com a frase da tool, ou com a de último recurso', async () => {
    const sem = configOf({ tools: [toolOf({ allowedWhen: () => false })] });
    const fixa = configOf({
      tools: [toolOf({ allowedWhen: () => false, onNotAllowed: 'só time interno' })],
    });
    const viva = configOf({
      tools: [toolOf({
        allowedWhen: () => false,
        onNotAllowed: (ctx: IToolContext) => `sem permissão para ${String(ctx.userId)}`,
      })],
    });

    for (const [config, texto] of [
      [sem, TOOL_NOT_ALLOWED_FALLBACK],
      [fixa, 'só time interno'],
      [viva, 'sem permissão para u1'],
    ] as const) {
      const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

      expect(done.content).toBe(texto);
      expect(done.record.isError).toBe(true);
    }
  });

  /** ⚠️ Condição satisfeita não atrapalha: a tool roda normalmente. */
  it('condição satisfeita deixa executar', async () => {
    const config = configOf({ tools: [toolOf({ allowedWhen: () => true })] });
    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toBe('a tabela');
    expect(done.record.isError).toBe(false);
  });

  /**
   * ⛔ A PROMESSA CENTRAL. Handler que explode não pode derrubar o run: a
   * exceção vira resultado de erro e o modelo responde com jeito. Sem isto, um
   * defeito dentro de UMA tool mata a geração inteira com rastro opaco.
   */
  it('handler que explode vira resultado de erro, e não exceção', async () => {
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.reject(new Error('banco caiu')) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toContain(TOOL_ERROR_MESSAGE_PREFIX);
    expect(done.content).toContain('banco caiu');
    expect(done.record.isError).toBe(true);
  });

  /** ⚠️ Handler que lança SÍNCRONO também: o `try` cobre a chamada, não só a espera. */
  it('handler que lança antes de prometer também é coberto', async () => {
    const config = configOf({
      tools: [toolOf({
        handler: () => {
          throw new Error('argumento inválido');
        },
      })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toContain('argumento inválido');
    expect(done.record.isError).toBe(true);
  });
});

// ============== O ERRO NÃO É ENGOLIDO ==============

describe('o erro do handler sai por `onError` antes de virar resultado', () => {
  /**
   * ⛔ ENGOLIR SERIA O PIOR DOS DOIS MUNDOS: o modelo recebe "falhou" e a casa
   * não registra nada, então ninguém descobre que uma tool está quebrada — só
   * que as respostas pioraram. O gancho é o que leva o erro ao rastro.
   */
  it('o gancho recebe o erro original, com a fase', async () => {
    const { hooks, calls, errors } = spyHooks();
    const explosao = new Error('banco caiu');
    const config = configOf({
      hooks,
      tools: [toolOf({ handler: () => Promise.reject(explosao) })],
    });

    await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(errors).toEqual([explosao]);
    /* ⛔ A ORDEM IMPORTA: o erro sai ANTES de o resultado ser anunciado. */
    expect(calls).toEqual(['call:readChart', 'error:tool', 'result:readChart:erro']);
  });

  /** ⚠️ Tool inexistente e negada NÃO são erro de execução: nada a relatar. */
  it('tool inexistente e negada não acionam `onError`', async () => {
    const ausente = spyHooks();

    await executeToolCall({
      call: callOf({ name: 'naoExiste' }),
      config: configOf({ hooks: ausente.hooks }),
      toolContext: CONTEXT,
    });

    const negada = spyHooks();

    await executeToolCall({
      call: callOf(),
      config: configOf({ hooks: negada.hooks, tools: [toolOf({ allowedWhen: () => false })] }),
      toolContext: CONTEXT,
    });

    expect(ausente.errors).toEqual([]);
    expect(negada.errors).toEqual([]);
    expect(ausente.calls).toEqual(['call:naoExiste', 'result:naoExiste:erro']);
  });

  it('o caminho que dá certo anuncia chamada e resultado, nessa ordem', async () => {
    const { hooks, calls } = spyHooks();

    await executeToolCall({ call: callOf(), config: configOf({ hooks }), toolContext: CONTEXT });

    expect(calls).toEqual(['call:readChart', 'result:readChart:ok']);
  });

  /** ⚠️ SEM GANCHO NENHUM TAMBÉM NÃO LANÇA: `hooks` é opcional. */
  it('config sem ganchos executa igual', async () => {
    const done = await executeToolCall({
      call: callOf(),
      config: configOf({ hooks: undefined }),
      toolContext: CONTEXT,
    });

    expect(done.content).toBe('a tabela');
  });
});

// ============== O CORTE ==============

describe('o resultado grande é cortado antes de voltar ao contexto', () => {
  /**
   * ⛔ SEM O CORTE, UMA TOOL DERRUBA O RUN POR TAMANHO: o resultado volta como
   * mensagem e vira prompt token na volta seguinte. Uma consulta que devolve
   * cem mil caracteres estoura a janela do modelo, e a falha aparece como
   * recusa do provedor, longe da tool que a causou.
   */
  it('corta no teto, e o registro conta o texto CORTADO', async () => {
    const enorme = 'x'.repeat(TOOL_RESULT_MAX_CHARS + 500);
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.resolve({ content: enorme }) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toHaveLength(TOOL_RESULT_MAX_CHARS);
    /* ⛔ O REGISTRO MEDE O QUE VOLTA, não o que a tool produziu: é esse número
       que explica o consumo da volta seguinte, e contar o original faria o
       rastro culpar a tool por tokens que nunca desceram. */
    expect(done.record.resultChars).toBe(TOOL_RESULT_MAX_CHARS);
  });

  it('resultado no tamanho exato do teto não é cortado', async () => {
    const justo = 'y'.repeat(TOOL_RESULT_MAX_CHARS);
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.resolve({ content: justo }) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toBe(justo);
  });

  /**
   * ⚠️ O GANCHO VÊ O TEXTO INTEIRO, e o contexto vê o cortado. É de propósito:
   * quem observa precisa do que a tool realmente devolveu para diagnosticar,
   * e o modelo precisa do que cabe. Cortar antes do gancho esconderia o
   * tamanho real de quem investiga por que a resposta ficou pela metade.
   */
  it('o gancho de resultado recebe o texto sem corte', async () => {
    const enorme = 'z'.repeat(TOOL_RESULT_MAX_CHARS + 50);
    const vistos: number[] = [];
    const config = configOf({
      hooks: {
        onToolResult: (_tool, result: IToolOutput) => {
          vistos.push(result.content.length);
        },
      },
      tools: [toolOf({ handler: () => Promise.resolve({ content: enorme }) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(vistos).toEqual([TOOL_RESULT_MAX_CHARS + 50]);
    expect(done.content).toHaveLength(TOOL_RESULT_MAX_CHARS);
  });

  it('resultado vazio é vazio, e não erro', async () => {
    const config = configOf({
      tools: [toolOf({ handler: () => Promise.resolve({ content: '' }) })],
    });

    const done = await executeToolCall({ call: callOf(), config, toolContext: CONTEXT });

    expect(done.content).toBe('');
    expect(done.record.resultChars).toBe(0);
    expect(done.record.isError).toBe(false);
  });
});
