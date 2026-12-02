import { TranslateInput, TranslateResult, TranslationFailedError, TranslationUnavailableError } from './types'
import { translateWithAliyun } from './aliyun-translator'
import { translateWithOllama } from './ollama-translator'
import { guardAliyunRequests, readTranslationSetting } from './quota'

function cleanMarkdown(text: string): string {
  return text
    .replace(/^\*{1,3}\s*/g, '').replace(/\*{1,3}$/g, '').replace(/\*{1,2}/g, '')
    .replace(/^#{1,4}\s*/g, '').replace(/^_{1,3}\s*/g, '').replace(/_{1,3}$/g, '')
    .trim()
}

export async function translateArticle(input: TranslateInput): Promise<TranslateResult> {
  const provider = readTranslationSetting('translation_provider', 'aliyun')
  const allowFallback = readTranslationSetting('allow_translation_fallback', 'false') === 'true'

  const chain = []
  if (provider === 'aliyun') {
    chain.push({ name: 'aliyun', translate: (article: TranslateInput) => translateWithAliyun(article, guardAliyunRequests(article.articleId)) })
  }
  if (provider === 'ollama' || (provider === 'aliyun' && allowFallback)) {
    chain.push({ name: 'ollama', translate: translateWithOllama })
  }

  let failure: TranslationFailedError | undefined
  let unavailableReason = ''
  for (const step of chain) {
    try {
      console.log(`[Translation] #${input.articleId} ${step.name}...`)
      const result = await step.translate(input)
      result.title_cn = cleanMarkdown(result.title_cn)
      result.abstract_cn = cleanMarkdown(result.abstract_cn)
      if (!result.title_cn || !result.abstract_cn) {
        throw new TranslationFailedError(step.name + ' returned an empty translation')
      }
      console.log(`[Translation] #${input.articleId} ${step.name} ok: ${result.title_cn.slice(0, 30)}`)
      return result
    } catch (e) {
      console.warn(`[Translation] #${input.articleId} ${step.name}: ${String(e)}`)
      if (e instanceof TranslationFailedError) failure = e
      else unavailableReason = String(e)
    }
  }

  throw failure ?? new TranslationUnavailableError(unavailableReason || '所有翻译服务均不可用')
}
