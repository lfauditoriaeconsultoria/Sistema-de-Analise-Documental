import { createAdminClient } from '@/lib/supabase/admin'
import { DocumentoParaIA, mediaTypeVisual } from './generate-item'
import { PerfilOperadorDocTipo } from '@/types/perfil-operador'

/** Teto por arquivo enviado à IA como imagem/PDF (o limite da API é 32 MB por requisição) */
const MAX_BYTES_VISUAL = 8 * 1024 * 1024

interface LinhaDocumento {
  tipo:         string
  filename:     string
  file_path:    string
  content_text: string | null
}

/**
 * Prepara os documentos de um item para a IA.
 *
 * Quem tem texto extraído segue como texto (barato). Quem não tem — PDF
 * escaneado, print, foto — é baixado do storage e vai como arquivo, para ser
 * lido visualmente. Antes esses documentos eram simplesmente descartados: ficavam
 * vinculados ao item, mas a IA nunca via o conteúdo.
 */
export async function carregarDocumentosParaIA(linhas: LinhaDocumento[]): Promise<DocumentoParaIA[]> {
  const admin = createAdminClient()

  return Promise.all(linhas.map(async (d): Promise<DocumentoParaIA> => {
    const base: DocumentoParaIA = {
      tipo:         d.tipo as PerfilOperadorDocTipo,
      filename:     d.filename,
      content_text: d.content_text,
    }

    if (d.content_text) return base

    const mediaType = mediaTypeVisual(d.filename)
    if (!mediaType) {
      console.warn(`[perfil-operador] ${d.filename}: sem texto e formato não legível visualmente — ignorado`)
      return base
    }

    try {
      const { data: blob, error } = await admin.storage.from('perfil-operador-uploads').download(d.file_path)
      if (error || !blob) {
        console.warn(`[perfil-operador] ${d.filename}: falha ao baixar para leitura visual —`, error?.message)
        return base
      }
      const buffer = Buffer.from(await blob.arrayBuffer())
      if (buffer.byteLength > MAX_BYTES_VISUAL) {
        console.warn(`[perfil-operador] ${d.filename}: ${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB excede o limite para leitura visual — ignorado`)
        return base
      }
      return { ...base, binario: { base64: buffer.toString('base64'), mediaType } }
    } catch (err) {
      console.warn(`[perfil-operador] ${d.filename}: erro ao preparar leitura visual —`, err)
      return base
    }
  }))
}
