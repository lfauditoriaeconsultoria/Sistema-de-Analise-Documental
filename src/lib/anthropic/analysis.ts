import { getAnthropicClient } from './client'
import { ReferenceDocument, Theme, Subtopic, OeaCriteria, OeaItem, CompliancePoint, ImprovementSuggestion, ComplianceLevel, Report } from '@/types'

export interface PromptResponse {
  prompt: string
  response: string
}

export interface AnalysisResult {
  overall_compliance: ComplianceLevel
  compliance_score: number
  summary: string
  criteria_used: string
  prompt_responses: PromptResponse[]
  conforming_points: CompliancePoint[]
  partial_points: CompliancePoint[]
  non_conforming_points: CompliancePoint[]
  improvement_suggestions: ImprovementSuggestion[]
  conclusion: string
  raw_analysis: string
}

export type DocumentInput =
  | { type: 'text'; content: string }
  | { type: 'image'; base64: string; mediaType: string }

export interface AnalysisReferenceLink {
  name: string
  url: string
  content: string
}

export interface AdequacyProposal {
  reference: string
  original: string
  proposed: string
  justification: string
  lgpd_basis: string
}

export interface AdequacyResult {
  proposals: AdequacyProposal[]
}

export const ADEQUACY_RAW_PREFIX = '__ADEQUACY__'

// Fixes literal (unescaped) newlines/tabs inside JSON string values — common when
// Claude writes multi-line proposed text without escaping.
function fixJsonString(raw: string): string {
  let inString = false, escaped = false, result = ''
  for (const char of raw) {
    if (escaped) { result += char; escaped = false; continue }
    if (char === '\\') { escaped = true; result += char; continue }
    if (char === '"') { inString = !inString; result += char; continue }
    if (inString) {
      if (char === '\n') { result += '\\n'; continue }
      if (char === '\r') { result += '\\r'; continue }
      if (char === '\t') { result += '\\t'; continue }
    }
    result += char
  }
  return result
}

// ── Base de conhecimento enviada à IA ─────────────────────────────────────────

/**
 * Orçamento de caracteres da base de conhecimento enviada em cada análise.
 *
 * O teto era de 4.000 caracteres POR MATERIAL, herdado de quando o modelo tinha
 * contexto pequeno. Na prática descartava 58% da base cadastrada — o "Manual -
 * Segurança Física" chegava à IA com 18% do conteúdo. Em modo restrito isso é
 * grave: a IA recebia um pedaço do manual e completava o resto com conhecimento
 * de treinamento, exatamente o que o modo restrito proíbe.
 */
const MAX_CHARS_BASE_TOTAL = 300_000

/**
 * Cota de caracteres de cada material, na mesma ordem em que foram passados.
 *
 * Tudo que couber no orçamento vai inteiro — a base cadastrada hoje soma 269 mil
 * caracteres e portanto cabe por completo. Se a seleção exceder o orçamento, a
 * sobra de quem é pequeno é redistribuída entre os maiores: divisão igual pura
 * limitaria um manual de 22 mil caracteres à média, mesmo com os outros materiais
 * não usando a cota deles. Quem acabar cortado é marcado como cortado no prompt,
 * para a IA não presumir o restante.
 */
function cotasPorMaterial(tamanhos: number[]): number[] {
  const cotas = tamanhos.map(() => 0)
  let restante = MAX_CHARS_BASE_TOTAL
  let abertos = tamanhos.map((_, i) => i)

  while (abertos.length > 0) {
    const fatia = Math.floor(restante / abertos.length)
    const cabem = abertos.filter(i => tamanhos[i] <= fatia)
    if (cabem.length === 0) {
      for (const i of abertos) cotas[i] = fatia
      break
    }
    for (const i of cabem) {
      cotas[i] = tamanhos[i]
      restante -= tamanhos[i]
    }
    abertos = abertos.filter(i => !cabem.includes(i))
  }
  return cotas
}

function trechoReferencia(label: string, conteudo: string | null, cota: number): string {
  const texto = conteudo ?? ''
  if (!texto) return `### ${label}\n(sem conteúdo extraído)`
  if (texto.length <= cota) return `### ${label}\n${texto}`
  return `### ${label}\n${texto.slice(0, cota)}\n[ATENÇÃO: este material de referência foi cortado aqui — ${cota.toLocaleString('pt-BR')} de ${texto.length.toLocaleString('pt-BR')} caracteres. Não presuma o que havia no restante nem complete com conhecimento próprio.]`
}

function buildRefContext(referenceDocs: ReferenceDocument[], restrictToContext: boolean | undefined, escopo: string): string {
  if (referenceDocs.length === 0) {
    return restrictToContext
      ? 'NENHUM material de referência foi fornecido. Em MODO RESTRITO não existe base para fundamentar apontamentos — aplique integralmente as regras do modo restrito acima.'
      : `Nenhum documento de referência cadastrado para ${escopo}.`
  }
  const cotas = cotasPorMaterial(referenceDocs.map(d => (d.content ?? '').length))
  return referenceDocs
    .map((d, i) => trechoReferencia(d.version ? `${d.name} (${d.version})` : d.name, d.content, cotas[i]))
    .join('\n\n')
}

function buildLinksSection(referenceLinks: AnalysisReferenceLink[]): string {
  if (referenceLinks.length === 0) return ''
  // Orçamento próprio: os links são poucos e curtos na prática, e separá-los evita
  // que um link grande consuma a cota dos manuais da base.
  const cotas = cotasPorMaterial(referenceLinks.map(l => l.content.length))
  const corpo = referenceLinks.map((l, i) => trechoReferencia(`${l.name} (${l.url})`, l.content, cotas[i])).join('\n\n')
  return `\n\n## Links de Referência Externos\nConteúdos extraídos de páginas web selecionadas para esta análise:\n\n${corpo}`
}

/**
 * Bloco de modo restrito — o colaborador desativou o conhecimento externo.
 *
 * A versão anterior era uma frase genérica no meio do prompt, enquanto o resto do
 * prompt pedia o oposto: a missão dizia "e nas normas aplicáveis" e o schema exigia
 * um artigo de lei em cada apontamento. Resultado: a IA citava "art. 37 da LGPD" e a
 * sigla "ROPA" sem que nenhum dos dois constasse na base da LF. As proibições abaixo
 * são explícitas, e LEMBRETE_MODO_RESTRITO fecha o cerco no fim do prompt.
 */
const MODO_RESTRITO = `
## ⚠️ MODO RESTRITO — FONTE ÚNICA DE CONHECIMENTO
O colaborador DESATIVOU o conhecimento externo. Esta análise deve se basear EXCLUSIVAMENTE em:
(a) os materiais de referência reproduzidos na seção "Materiais de Referência Cadastrados";
(b) os links de referência reproduzidos nesta instrução, se houver;
(c) as instruções específicas do gestor, se houver;
(d) o conteúdo do documento do cliente enviado para análise.

É PROIBIDO nesta análise:
1. Citar lei, artigo, inciso, parágrafo, norma, instrução normativa, portaria, ISO ou qualquer referência normativa que não apareça LITERALMENTE nos materiais acima — nem como fundamento, nem entre parênteses, nem no campo de referência.
2. Introduzir siglas, jargões ou nomes de frameworks ausentes dos materiais acima (ex.: "ROPA", "DPIA", "DPO", "GDPR", "NIST", "COSO"). Use as palavras dos próprios materiais.
3. Apresentar como exigência algo que você sabe por treinamento mas que não está escrito nos materiais acima.
4. Presumir o conteúdo de um material marcado como cortado.

QUANDO FALTAR BASE: não recorra ao seu conhecimento. Escreva literalmente "Informação não disponível na base de conhecimento fornecida." ou simplesmente não registre o apontamento.

Todo apontamento precisa ser rastreável a um trecho dos materiais acima. Se você não consegue indicar onde está escrito, o apontamento não deve existir.
`

/** Como preencher os campos de fundamentação quando o modo restrito está ativo */
const CAMPOS_MODO_RESTRITO = `
## Preenchimento dos Campos em Modo Restrito
- Campos de referência/fundamentação ("reference", "lgpd_basis"): identifique o material fornecido e a seção — ex.: "Manual - Segurança da Informação – item 4.2" ou "Modelo de Cláusulas – parágrafo sobre registros de tratamento". Só escreva artigo de lei se ele estiver literalmente no material citado.
- "criteria_used": liste apenas os materiais de referência efetivamente fornecidos nesta análise, pelos nomes que aparecem acima. Não acrescente normas que não foram fornecidas.
`

/** Reforço no fim do prompt — a última instrução lida é a que mais pesa */
const LEMBRETE_MODO_RESTRITO = `
⚠️ LEMBRETE FINAL — MODO RESTRITO: antes de devolver o JSON, releia cada apontamento e remova (ou substitua por "Informação não disponível na base de conhecimento fornecida.") tudo que você não conseguir localizar em um trecho dos materiais de referência reproduzidos acima — inclusive artigos de lei, normas, siglas e jargões vindos do seu conhecimento próprio.
`

function buildAdequacySystemPrompt(
  referenceDocs: ReferenceDocument[],
  referenceLinks: AnalysisReferenceLink[] = [],
  restrictToContext?: boolean,
): string {
  const refContext = buildRefContext(referenceDocs, restrictToContext, 'LGPD')

  const linksSection = buildLinksSection(referenceLinks)

  const restrictionSection = restrictToContext ? MODO_RESTRITO : ''

  return `Você é um especialista sênior em LGPD (Lei Geral de Proteção de Dados — Lei nº 13.709/2018) da LF Auditoria e Consultoria.
${restrictionSection}
## Sua Missão
Analisar o documento fornecido e identificar APENAS as cláusulas/seções que necessitam de adequação${restrictToContext ? ' em relação aos materiais de referência fornecidos abaixo' : ' à LGPD'}, propondo uma reescrita objetiva para cada uma.

## Materiais de Referência Cadastrados
${refContext}
${linksSection}

## Instruções
1. Leia o documento identificando cláusulas com problemas de conformidade LGPD
2. Para cada cláusula problemática: registre a referência, um trecho representativo do texto original (máx. 400 caracteres), o texto proposto (completo e adequado) e a justificativa em 1-2 frases
3. ${restrictToContext ? 'Fundamente cada proposta no trecho correspondente dos materiais de referência fornecidos (material e seção). Só cite artigo/inciso da LGPD se o artigo constar literalmente nesses materiais' : 'Fundamente cada proposta no artigo/inciso específico da LGPD'}
4. CRÍTICO: O JSON deve estar COMPLETO e válido. Se estiver próximo do limite, feche o array e o JSON corretamente antes de parar.

${restrictToContext ? CAMPOS_MODO_RESTRITO : ''}
## Formato de Resposta
Responda SOMENTE com este JSON válido, sem texto adicional:
{
  "proposals": [
    {
      "reference": "<identificação da cláusula/seção>",
      "original": "<trecho representativo — máx. 400 caracteres>",
      "proposed": "<texto proposto completo e adequado à LGPD>",
      "justification": "<motivo da alteração em 1-2 frases>",
      "lgpd_basis": "${restrictToContext ? '<material de referência e seção que fundamentam a proposta — artigo de lei SOMENTE se constar literalmente no material; caso contrário escreva: Não consta na base de conhecimento fornecida>' : '<art. X, § Y da LGPD>'}"
    }
  ]
}

Use linguagem formal e profissional em português brasileiro.
${restrictToContext ? LEMBRETE_MODO_RESTRITO : ''}`
}

function buildSystemPrompt(
  theme: Theme,
  subtopic: Subtopic | null,
  referenceDocs: ReferenceDocument[],
  customPrompts: Array<{ title: string; content: string }>,
  customThemeName?: string,
  customSubtopicName?: string,
  oeaCriteria?: OeaCriteria | null,
  oeaItem?: OeaItem | null,
  restrictToContext?: boolean,
  referenceLinks: AnalysisReferenceLink[] = [],
  oeaCriteriaList?: OeaCriteria[],
): string {
  const themeName = customThemeName || theme.name
  const subtopicName = customSubtopicName || subtopic?.name

  const refContext = buildRefContext(referenceDocs, restrictToContext, 'este tema/subtema')

  const linksSection = buildLinksSection(referenceLinks)

  const promptsSection = customPrompts.length > 0
    ? `\n## Instruções Específicas do Gestor\nAs instruções abaixo foram definidas pelo gestor para este tipo de análise. Responda a cada uma delas de forma objetiva com base no documento analisado.\n${customPrompts.map((p, i) => `### Instrução ${i + 1}: ${p.title}\n${p.content}`).join('\n\n')}\n`
    : ''

  const REF_OEA = 'IN RFB Nº 2.318 de 26/03/2026 e Portaria COANA Nº 187 de 02/04/2026'
  let oeaFocusSection = ''
  if (oeaCriteriaList && oeaCriteriaList.length > 1) {
    const criteriaLines = oeaCriteriaList
      .map(c => `- **Critério ${c.number} - ${c.name}**: ${c.description ?? ''}`)
      .join('\n')
    oeaFocusSection = `\n## Foco da Análise: Múltiplos Critérios OEA (${REF_OEA})\nAnalise o documento avaliando a conformidade com TODOS os critérios listados abaixo:\n${criteriaLines}\n`
  } else if (oeaItem && oeaCriteria) {
    oeaFocusSection = `\n## Foco da Análise: OEA Critério ${oeaCriteria.number} - ${oeaCriteria.name} / Item ${oeaItem.item_number}\n**Requisito específico a avaliar:**\n${oeaItem.description}\n\nAnalise o documento com foco neste requisito específico do OEA (${REF_OEA}). Avalie se o documento comprova, demonstra ou está em conformidade com este item em particular.\n`
  } else if (oeaCriteria) {
    oeaFocusSection = `\n## Foco da Análise: OEA Critério ${oeaCriteria.number} - ${oeaCriteria.name}\n**Descrição do critério:**\n${oeaCriteria.description ?? ''}\n\nAnalise o documento com foco nos requisitos deste critério do OEA (${REF_OEA}).\n`
  }
  // Em modo restrito a redação do requisito cadastrada no sistema é a medida de
  // conformidade — o texto da IN/Portaria não é reproduzido no prompt.
  if (oeaFocusSection && restrictToContext) {
    oeaFocusSection += 'Em MODO RESTRITO, a redação do requisito reproduzida acima e os materiais de referência fornecidos são a única medida de conformidade. Não recorra ao texto integral da IN/Portaria, que não está reproduzido nesta análise.\n'
  }

  const restrictionSection = restrictToContext ? MODO_RESTRITO : ''

  return `Você é um especialista sênior em compliance e auditoria da LF Auditoria e Consultoria, com profundo conhecimento em ${themeName}${subtopicName ? ` - ${subtopicName}` : ''}.

${restrictionSection}
## Sua missão
Analisar documentos de clientes com rigor técnico, identificando pontos de conformidade e não conformidade ${restrictToContext ? 'com base EXCLUSIVAMENTE nos materiais de referência reproduzidos abaixo e no conteúdo do documento do cliente' : 'com base nos materiais de referência abaixo e nas normas aplicáveis'}.
${oeaFocusSection}
## Materiais de Referência Cadastrados
${refContext}
${linksSection}
${promptsSection}
## Instruções de Análise
1. Leia o documento do cliente atentamente
2. Responda objetivamente a cada instrução específica do gestor (se houver)
3. Compare item a item com os requisitos dos materiais de referência
4. Classifique cada ponto como: CONFORME, PARCIALMENTE CONFORME ou NÃO CONFORME
5. Justifique tecnicamente cada apontamento
6. Proponha sugestões de melhoria objetivas e acionáveis
7. Determine o grau geral de conformidade

${restrictToContext ? CAMPOS_MODO_RESTRITO : ''}
## Formato de Resposta
Responda SEMPRE em JSON válido com a seguinte estrutura exata:
{
  "prompt_responses": [
    { "prompt": "<título/instrução do gestor>", "response": "<sua resposta objetiva sobre o documento em relação a essa instrução específica>" }
  ],
  "overall_compliance": "conforme" | "parcialmente_conforme" | "nao_conforme",
  "compliance_score": <número de 0 a 100>,
  "summary": "<resumo executivo do documento analisado, 3-5 frases>",
  "criteria_used": "<lista dos critérios e normas utilizados na avaliação>",
  "conforming_points": [
    { "item": "<item avaliado>", "description": "<justificativa>", "reference": "<norma/artigo de referência>" }
  ],
  "partial_points": [
    { "item": "<item avaliado>", "description": "<o que está parcialmente atendido e o que falta>", "reference": "<norma/artigo>" }
  ],
  "non_conforming_points": [
    { "item": "<item avaliado>", "description": "<justificativa da não conformidade>", "reference": "<norma/artigo>" }
  ],
  "improvement_suggestions": [
    { "priority": "alta" | "media" | "baixa", "item": "<ponto a melhorar>", "suggestion": "<ação recomendada objetiva>", "reference": "<norma/artigo>" }
  ],
  "conclusion": "<conclusão técnica completa da análise, incluindo recomendações gerais>"
}

Se não houver instruções específicas do gestor, retorne "prompt_responses" como array vazio [].
Seja criterioso, técnico e preciso. Use linguagem formal e profissional em português brasileiro.
${restrictToContext ? LEMBRETE_MODO_RESTRITO : ''}`
}

export async function analyzeDocument(
  input: DocumentInput,
  documentName: string,
  theme: Theme,
  subtopic: Subtopic | null,
  referenceDocs: ReferenceDocument[],
  customPrompts: Array<{ title: string; content: string }> = [],
  customThemeName?: string,
  customSubtopicName?: string,
  oeaCriteria?: OeaCriteria | null,
  oeaItem?: OeaItem | null,
  restrictToContext?: boolean,
  referenceLinks: AnalysisReferenceLink[] = [],
  workType: 'report' | 'adequacy' = 'report',
  oeaCriteriaList?: OeaCriteria[],
): Promise<AnalysisResult> {
  const client = getAnthropicClient()

  // ── Adequacy proposal path ────────────────────────────────────────────────────
  if (workType === 'adequacy') {
    const systemPrompt = buildAdequacySystemPrompt(referenceDocs, referenceLinks, restrictToContext)
    type ContentBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } }
    const userContent: string | ContentBlock[] = input.type === 'image'
      ? [
          { type: 'image', source: { type: 'base64', media_type: (['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const).includes(input.mediaType as 'image/jpeg') ? input.mediaType as 'image/jpeg' : 'image/jpeg', data: input.base64 } },
          { type: 'text', text: `## Documento para Adequação à LGPD: "${documentName}"\n\nAnalise a imagem do documento acima conforme as instruções.` },
        ]
      : `## Documento para Adequação à LGPD: "${documentName}"\n\n${input.content.substring(0, 50000)}`

    type SysBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
    const response = await client.messages.create(
      {
        model: 'claude-sonnet-4-6',
        max_tokens: 16000,
        system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] as SysBlock[] as Parameters<typeof client.messages.create>[0]['system'],
        messages: [{ role: 'user', content: userContent as Parameters<typeof client.messages.create>[0]['messages'][0]['content'] }],
      },
      { headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } },
    )

    const firstBlock = response.content[0]
    const rawText = firstBlock?.type === 'text' ? firstBlock.text : ''
    if (!rawText) throw new Error('A IA não retornou conteúdo para a proposta de adequação.')
    if (response.stop_reason === 'max_tokens') {
      console.warn('[adequacy] resposta cortada em max_tokens — tentando parsear JSON parcial')
    }
    const jsonMatch = rawText.match(/\{[\s\S]*\}/)
    if (!jsonMatch) throw new Error(`A IA não retornou um JSON válido para a proposta de adequação. Resposta recebida: ${rawText.substring(0, 200)}`)
    let parsed: AdequacyResult
    try {
      parsed = JSON.parse(jsonMatch[0])
    } catch {
      try {
        parsed = JSON.parse(fixJsonString(jsonMatch[0]))
      } catch (parseErr) {
        throw new Error(`Erro ao interpretar a resposta da IA: ${parseErr instanceof Error ? parseErr.message : 'JSON inválido'}`)
      }
    }

    return {
      overall_compliance: 'parcialmente_conforme' as ComplianceLevel,
      compliance_score: 0,
      summary: '',
      criteria_used: 'LGPD — Lei nº 13.709/2018',
      prompt_responses: [],
      conforming_points: [],
      partial_points: [],
      non_conforming_points: [],
      improvement_suggestions: [],
      conclusion: '',
      raw_analysis: ADEQUACY_RAW_PREFIX + JSON.stringify(parsed),
    }
  }

  // ── Standard compliance report path ──────────────────────────────────────────
  const systemPrompt = buildSystemPrompt(theme, subtopic, referenceDocs, customPrompts, customThemeName, customSubtopicName, oeaCriteria, oeaItem, restrictToContext, referenceLinks, oeaCriteriaList)

  type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } }

  let userContent: string | ContentBlock[]

  if (input.type === 'image') {
    const validMediaTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
    type ValidMediaType = typeof validMediaTypes[number]
    const mediaType: ValidMediaType = validMediaTypes.includes(input.mediaType as ValidMediaType)
      ? (input.mediaType as ValidMediaType)
      : 'image/jpeg'

    userContent = [
      {
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: input.base64 },
      },
      {
        type: 'text',
        text: `## Documento para Análise: "${documentName}"\n\nAnalise a imagem do documento acima conforme as instruções.`,
      },
    ]
  } else {
    userContent = `## Documento para Análise: "${documentName}"\n\n${input.content.substring(0, 50000)}`
  }

  type SysBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }

  const response = await client.messages.create(
    {
      model: 'claude-sonnet-4-6',
      max_tokens: 16000,
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] as SysBlock[] as Parameters<typeof client.messages.create>[0]['system'],
      messages: [{ role: 'user', content: userContent as Parameters<typeof client.messages.create>[0]['messages'][0]['content'] }],
    },
    { headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } },
  )

  const rawText = response.content[0].type === 'text' ? response.content[0].text : ''

  const jsonMatch = rawText.match(/\{[\s\S]*\}/)
  if (!jsonMatch) {
    throw new Error('A IA não retornou um JSON válido na análise.')
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let parsed: any
  try {
    parsed = JSON.parse(jsonMatch[0])
  } catch {
    parsed = JSON.parse(fixJsonString(jsonMatch[0]))
  }

  return {
    overall_compliance: parsed.overall_compliance ?? 'nao_conforme',
    compliance_score: Math.min(100, Math.max(0, parsed.compliance_score ?? 0)),
    summary: parsed.summary ?? '',
    criteria_used: parsed.criteria_used ?? '',
    prompt_responses: parsed.prompt_responses ?? [],
    conforming_points: parsed.conforming_points ?? [],
    partial_points: parsed.partial_points ?? [],
    non_conforming_points: parsed.non_conforming_points ?? [],
    improvement_suggestions: parsed.improvement_suggestions ?? [],
    conclusion: parsed.conclusion ?? '',
    raw_analysis: rawText,
  }
}

const REPORT_PATCH_PREFIX = 'REPORT_PATCH:'

export async function chatWithAnalysis(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  analysisContext: string,
  theme: Theme,
  subtopic: Subtopic | null,
  documentContent: string = '',
  documentImage?: { base64: string; mediaType: string } | null,
  currentReport?: Report | null,
): Promise<{ message: string; patch: Partial<Report> | null }> {
  const client = getAnthropicClient()

  const documentSection = documentContent.trim()
    ? `\n## Conteúdo Original do Documento Analisado\n${documentContent.substring(0, 50000)}\n`
    : documentImage
      ? '\n## Documento Original\nO documento enviado é uma imagem — consulte-a nas mensagens da conversa.\n'
      : ''

  const reportState = currentReport
    ? JSON.stringify({
        summary: currentReport.summary,
        conclusion: currentReport.conclusion,
        criteria_used: currentReport.criteria_used,
        overall_compliance: currentReport.overall_compliance,
        compliance_score: currentReport.compliance_score,
        conforming_points: currentReport.conforming_points,
        partial_points: currentReport.partial_points,
        non_conforming_points: currentReport.non_conforming_points,
        improvement_suggestions: currentReport.improvement_suggestions,
        prompt_responses: currentReport.prompt_responses,
      })
    : null

  const editSection = reportState
    ? `\n## Estado Atual do Relatório\n${reportState}\n
## Capacidade de Edição
Quando o colaborador solicitar alterações no relatório (remover apontamentos, alterar textos, adicionar sugestões, recalcular score etc.), você PODE editar o relatório diretamente.

Para aplicar edições, após a sua resposta de texto normal, adicione EXATAMENTE este bloco no final:

REPORT_PATCH:{"campo": valor}

Campos editáveis:
- "summary": resumo executivo (string)
- "conclusion": conclusão da análise (string)
- "criteria_used": critérios utilizados (string)
- "overall_compliance": "conforme" | "parcialmente_conforme" | "nao_conforme"
- "compliance_score": 0 a 100
- "conforming_points": [{item, description, reference}]
- "partial_points": [{item, description, reference}]
- "non_conforming_points": [{item, description, reference}]
- "improvement_suggestions": [{priority: "alta"|"media"|"baixa", item, suggestion, reference}]
- "prompt_responses": [{prompt, response}]

Inclua NO PATCH apenas os campos que precisam mudar — não copie campos que não foram alterados.
Quando NÃO houver edição, NÃO inclua o bloco REPORT_PATCH.\n`
    : ''

  const systemPrompt = `Você é um assistente especialista da LF Auditoria e Consultoria, auxiliando na análise de conformidade em ${theme.name}${subtopic ? ` - ${subtopic.name}` : ''}.

Você tem acesso ao documento original enviado pelo colaborador e ao relatório de análise gerado. Use ambos para responder com precisão às perguntas.
${documentSection}
## Relatório de Análise Gerado
${analysisContext}
${editSection}
Responda às perguntas do colaborador com base no documento e na análise, sendo claro, técnico e objetivo. Quando citar trechos do documento, indique que está referenciando o documento original. Use português brasileiro formal.`

  type TextBlock = { type: 'text'; text: string }
  type ImageBlock = { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } }
  type MsgContent = string | Array<TextBlock | ImageBlock>
  type ChatMsg = { role: 'user' | 'assistant'; content: MsgContent }

  let conversationMessages: ChatMsg[] = messages

  // Prepend image as first context turn so the model can see the document in all subsequent turns
  if (documentImage) {
    const validMediaTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
    const mediaType = validMediaTypes.includes(documentImage.mediaType as typeof validMediaTypes[number])
      ? (documentImage.mediaType as typeof validMediaTypes[number])
      : 'image/jpeg'

    conversationMessages = [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mediaType, data: documentImage.base64 },
          },
          { type: 'text', text: 'Este é o documento original enviado para análise. Consulte-o ao responder as perguntas.' },
        ],
      },
      {
        role: 'assistant',
        content: 'Entendido. Tenho acesso ao documento original e estou pronto para ajudar.',
      },
      ...messages,
    ]
  }

  type SysBlock2 = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }

  const response = await client.messages.create(
    {
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] as SysBlock2[] as Parameters<typeof client.messages.create>[0]['system'],
      messages: conversationMessages as Parameters<typeof client.messages.create>[0]['messages'],
    },
    { headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } },
  )

  const rawText = response.content[0].type === 'text' ? response.content[0].text : ''

  let message = rawText
  let patch: Partial<Report> | null = null

  const patchIndex = rawText.lastIndexOf(REPORT_PATCH_PREFIX)
  if (patchIndex !== -1) {
    const candidate = rawText.slice(patchIndex + REPORT_PATCH_PREFIX.length).trim()
    try {
      patch = JSON.parse(candidate)
      message = rawText.slice(0, patchIndex).trim()
    } catch {
      // malformed patch — return full text as message
    }
  }

  return { message, patch }
}
