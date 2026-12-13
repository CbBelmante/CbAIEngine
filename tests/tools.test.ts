/**
 * Testes — o registro de tools, o recorte e a recusa
 *
 * ⛔ QUAL DEFEITO ESTES CASOS PREVINEM. As quatro funções de `core/tools.ts`
 * estavam escritas, exportadas no módulo e INALCANÇÁVEIS: a barrica do `core`
 * reexportava `./toolRunner` e nunca `./tools`, então o pacote publicado
 * entregava só os tipos de tool. Quem consumia reimplementava registro e
 * recorte por fora — com nome duplicado deixando de ser pego e a recusa
 * custando uma volta do modelo. Nada acusava, porque função não exportada não
 * quebra build de ninguém: ela simplesmente não aparece.
 */

import { describe, expect, it } from 'vitest';

import {
  createToolRegistry,
  defineTool,
  DUPLICATE_TOOL_MESSAGE_PREFIX,
  filterToolsByCategory,
  filterToolsByScope,
  resolveToolRefusal,
  TOOL_NOT_ALLOWED_FALLBACK,
} from '../src/index';

import type { IToolContext, IToolDef } from '../src/index';

// ============== MOLDES ==============

function toolOf(over: Partial<IToolDef> = {}): IToolDef {
  return defineTool({
    name: 'readChart',
    description: 'Lê a tabela',
    schema: { type: 'object', properties: {} },
    category: 'read',
    handler: () => Promise.resolve({ content: 'ok' }),
    ...over,
  });
}

const CONTEXT = { userId: 'u1' } as unknown as IToolContext;

// ============== A BARRICA ==============

/**
 * ⛔ O CASO QUE PEGA O DEFEITO ORIGINAL, e o único que não se pode apagar: ele
 * importa da RAIZ do pacote, que é o que o consumidor vê. Os casos abaixo
 * passariam importando `core/tools` direto, mesmo com a barrica muda.
 */
describe('a superfície pública entrega o que o consumidor monta', () => {
  it('as quatro funções de tool chegam pela raiz', () => {
    for (const peca of [
      defineTool,
      createToolRegistry,
      filterToolsByCategory,
      filterToolsByScope,
      resolveToolRefusal,
    ]) {
      expect(typeof peca).toBe('function');
    }

    expect(DUPLICATE_TOOL_MESSAGE_PREFIX).toBeTypeOf('string');
  });
});

// ============== O REGISTRO ==============

describe('o registro recusa nome repetido', () => {
  it('monta a lista e acha por nome', () => {
    const registry = createToolRegistry([toolOf(), toolOf({ name: 'writeNote' })]);

    expect(registry.list()).toHaveLength(2);
    expect(registry.get('readChart')?.description).toBe('Lê a tabela');
    expect(registry.has('writeNote')).toBe(true);
    expect(registry.has('naoExiste')).toBe(false);
  });

  /**
   * ⛔ DUAS TOOLS COM O MESMO NOME É DEFEITO SILENCIOSO SEM ISTO: o modelo
   * recebe o nome uma vez, chama, e quem atende é a última registrada — que
   * pode ser a errada. O erro tem de nascer na montagem, não na chamada.
   */
  it('nome repetido lança na construção, e não na chamada', () => {
    expect(() => createToolRegistry([toolOf(), toolOf()]))
      .toThrow(`${DUPLICATE_TOOL_MESSAGE_PREFIX} readChart`);
  });

  it('e também quando se acrescenta depois', () => {
    const registry = createToolRegistry([toolOf()]);

    expect(() => registry.register(toolOf())).toThrow(DUPLICATE_TOOL_MESSAGE_PREFIX);
    expect(() => registry.register(toolOf({ name: 'outra' }))).not.toThrow();
  });

  it('registro vazio é lista vazia, e não erro', () => {
    expect(createToolRegistry().list()).toEqual([]);
  });
});

// ============== O RECORTE ==============

describe('o recorte filtra, e a ausência vale em todos', () => {
  /**
   * ⛔ AUSÊNCIA É "IRRESTRITA", NUNCA "NENHUM". Um `includes` cru sobre
   * `undefined` deixaria de fora toda tool que não declarou recorte — ou seja,
   * todas as que existem hoje — e o agente ficaria sem ferramenta sem erro
   * nenhum para explicar.
   */
  it('tool sem recorte vale em qualquer um', () => {
    const tools = [toolOf(), toolOf({ name: 'soNoPainel', scope: ['painel'] })];

    expect(filterToolsByScope({ tools, scope: 'painel' }).map((t) => t.name))
      .toEqual(['readChart', 'soNoPainel']);
    expect(filterToolsByScope({ tools, scope: 'outro' }).map((t) => t.name))
      .toEqual(['readChart']);
  });

  it('a categoria filtra quem só pode ler', () => {
    const tools = [toolOf(), toolOf({ name: 'manda', category: 'execute' })];

    expect(filterToolsByCategory({ tools, category: 'read' }).map((t) => t.name))
      .toEqual(['readChart']);
    expect(filterToolsByCategory({ tools, category: 'suggest' })).toEqual([]);
  });
});

// ============== A RECUSA ==============

describe('a recusa se explica antes de gastar uma volta', () => {
  /** ⚠️ Sem `allowedWhen`, permitida — e `undefined` é o que diz isso. */
  it('tool sem condição é permitida', () => {
    expect(resolveToolRefusal({ tool: toolOf(), context: CONTEXT })).toBeUndefined();
  });

  it('condição satisfeita também devolve permitida', () => {
    const tool = toolOf({ allowedWhen: () => true, onNotAllowed: 'não pode' });

    expect(resolveToolRefusal({ tool, context: CONTEXT })).toBeUndefined();
  });

  it('negada devolve a frase, e a frase pode depender do contexto', () => {
    const fixa = toolOf({ allowedWhen: () => false, onNotAllowed: 'só time interno' });
    const viva = toolOf({
      allowedWhen: () => false,
      onNotAllowed: (ctx: IToolContext) => `sem permissão para ${String(ctx.userId)}`,
    });

    expect(resolveToolRefusal({ tool: fixa, context: CONTEXT })).toBe('só time interno');
    expect(resolveToolRefusal({ tool: viva, context: CONTEXT }))
      .toBe('sem permissão para u1');
  });

  /**
   * ⛔ O CASO QUE EXIGE A DISTINÇÃO, e o defeito que ele consertou. Isto
   * devolvia `undefined` — o MESMO valor de "permitida" —, então quem
   * escrevesse `if (recusa) mostrarIndisponivel(recusa)` tratava a tool NEGADA
   * como disponível. Silenciosamente, porque ausência de texto não é ausência
   * de recusa, e o nome da função diz que ela resolve a recusa.
   */
  it('negada sem frase volta como texto, nunca como nulo', () => {
    const tool = toolOf({ allowedWhen: () => false });

    expect(resolveToolRefusal({ tool, context: CONTEXT })).toBe(TOOL_NOT_ALLOWED_FALLBACK);
  });

  /** ⛔ E A CONSEQUÊNCIA DISSO: nulo passa a significar permitida, e só. */
  it('nulo distingue permitida de negada, em todos os casos', () => {
    const casos: ReadonlyArray<readonly [IToolDef, boolean]> = [
      [toolOf(), true],
      [toolOf({ allowedWhen: () => true }), true],
      [toolOf({ allowedWhen: () => false }), false],
      [toolOf({ allowedWhen: () => false, onNotAllowed: 'não' }), false],
    ];

    for (const [tool, permitida] of casos) {
      const recusa = resolveToolRefusal({ tool, context: CONTEXT });

      expect(recusa === undefined).toBe(permitida);
    }
  });
});

// ============== A IDENTIDADE ==============

describe('defineTool devolve a mesma tool', () => {
  /**
   * ⚠️ O VALOR DELE É ONDE O ERRO APARECE, não o que ele faz: sem a função, um
   * literal solto só é confrontado com `IToolDef` na linha do CONSUMO. Em
   * tempo de execução é identidade, e este caso prende isso — se alguém passar
   * a copiar ou normalizar o objeto, quem guardou a referência perde.
   */
  it('é identidade, e não cópia', () => {
    const original: IToolDef = {
      name: 'x',
      description: 'd',
      schema: {},
      category: 'read',
      handler: () => Promise.resolve({ content: '' }),
    };

    expect(defineTool(original)).toBe(original);
  });
});
