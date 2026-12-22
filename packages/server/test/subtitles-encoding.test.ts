import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { MaterialStoreError, readSubtitleFile } from '../src/media/materials.ts'

const LINES: Record<string, string[]> = {
  'zh-cn': ['今天我们学习线性代数的基本概念', '矩阵的秩和行列式是这一章的重点', '请把笔记写在右边的面板里', '下一页会讲解向量空间的维度', '这道例题需要先化简再求解', '大家先看黑板上的公式', '这个定理的证明分三步', '课后请完成第三章的习题', '我们先回顾上节课的结论', '注意这里的符号不能写反', '坐标系的选择会影响结果', '这张图表显示了误差的变化', '请问这一步是否清楚', '我们用一个具体的例子说明', '数据集已经事先标注好了', '模型的训练分为两个阶段', '请打开讲义的第十二页', '这个概念和上周的内容相关', '结束之前我们总结三点', '下次课会做一次小测'],
  'zh-tw': ['這是今天課程的第一部分', '請把筆記寫在右邊的面板裡', '下一頁會講解向量空間的維度', '這道例題需要先化簡再求解', '大家先看黑板上的公式', '這個定理的證明分成三步', '課後請完成第三章的習題', '我們先回顧上節課的結論', '請注意這裡的符號不能寫反', '座標系的選擇會影響結果', '這張圖表顯示了誤差的變化', '請問這一步是否清楚', '我們用一個具體的例子說明', '資料集已經事先標註好了', '模型的訓練分成兩個階段', '請打開講義的第十二頁', '這個概念和上週的內容相關', '結束之前我們總結三點', '下次課會做一次小測', '謝謝大家的參與'],
  ja: ['今日は行列の基本を学びます。次のページで例題を解きます。ノートは右側に書いてください。黒板の式を先に見てください。授業の後で問題を解いてください。前回の結論をまず振り返ります。符号の向きに注意してください。座標の選び方で結果が変わります。', '次のページで例題を解きます', 'ノートは右側のパネルに書いてください', 'この定理の証明は三つの段階です', '黒板の式を先に見てください', '授業の後で第三章の問題を解いてください', '前回の結論をまず振り返ります', '符号の向きに注意してください', '座標の選び方で結果が変わります', 'このグラフは誤差の変化を示します', 'ここまでの説明は明確ですか', '具体的な例で説明します', 'データはあらかじめ標注されています', '学習は二つの段階に分かれます', 'テキストの十二ページを開いてください', 'この概念は先週の内容と関係します', '終わる前に三つまとめます', '次回は小テストを行います', '質問があればこの場で聞いてください', 'ご清聴ありがとうございます'],
  ko: ['오늘은 행렬의 기본을 배웁니다', '다음 쪽에서 예제를 풀게 됩니다', '노트는 오른쪽 패널에 적어 주세요', '이 정리의 증명은 세 단계입니다', '칠판의 식을 먼저 보세요', '수업 후에 문제를 푸세요', '전 시간의 결론을 먼저 돌아봅니다', '기호의 방향에 주의하세요', '좌표의 선택이 결과를 바꿉니다', '이 그래프는 오차의 변화를 보여 줍니다', '여기까지의 설명이 분명합니까', '구체적인 예로 설명하겠습니다', '자료는 미리 표시되어 있습니다', '학습은 두 단계로 나뉩니다', '교재의 열두 쪽을 열어 주세요', '이 개념은 지난주 내용과 관련됩니다', '끝나기 전에 세 가지로 정리합니다', '다음에는 작은 시험을 합니다', '질문이 있으면 지금 물어 보세요', '수고하셨습니다'],
  de: ['Die Größe der Straße ist für die Übersicht wichtig. Heute lernen wir die Grundlagen. Bitte schreiben Sie die Notizen auf. Achten Sie hier auf das Vorzeichen. Die Wahl ändert das Ergebnis für uns.', 'Heute lernen wir die Grundlagen der linearen Algebra', 'Bitte schreiben Sie die Notizen auf die rechte Seite', 'Die nächste Seite erklärt die Dimension des Raumes', 'Diese Aufgabe muss zuerst vereinfacht werden', 'Sehen Sie sich zuerst die Formel an der Tafel an', 'Der Beweis dieses Satzes hat drei Schritte', 'Bitte lösen Sie nach der Stunde die Aufgaben', 'Wir wiederholen zuerst das Ergebnis der letzten Stunde', 'Achten Sie hier auf das Vorzeichen', 'Die Wahl des Koordinatensystems ändert das Ergebnis', 'Dieses Diagramm zeigt die Änderung des Fehlers', 'Ist dieser Schritt bis hierhin klar', 'Wir erklären das an einem konkreten Beispiel', 'Der Datensatz wurde bereits beschriftet', 'Das Training gliedert sich in zwei Phasen', 'Bitte öffnen Sie Seite zwölf des Skripts', 'Dieser Begriff hängt mit der vorigen Woche zusammen', 'Vor dem Ende fassen wir drei Punkte zusammen', 'Das nächste Mal schreiben wir einen kurzen Test'],
  fr: ['La taille de la route est importante pour la vue d\'ensemble', 'Été à côté de la fenêtre, la lumière change', 'Aujourd\'hui nous étudions les bases de l\'algèbre', 'Écrivez les notes dans le panneau de droite', 'La page suivante explique la dimension de l\'espace', 'Cet exercice doit d\'abord être simplifié', 'Regardez d\'abord la formule au tableau', 'La preuve de ce théorème se fait en trois étapes', 'Après le cours, terminez les exercices du chapitre', 'Nous reprenons d\'abord la conclusion du cours précédent', 'Faites attention au signe dans cette ligne', 'Le choix du repère modifie le résultat', 'Ce graphique montre l\'évolution de l\'erreur', 'Cette étape est-elle claire jusqu\'ici', 'Nous expliquons cela par un exemple concret', 'Le jeu de données a déjà été annoté', 'L\'apprentissage se divise en deux phases', 'Ouvrez la page douze du document', 'Cette notion est liée au contenu de la semaine dernière', 'Avant de finir, nous résumons trois points'],
  es: ['El tamaño de la calle es importante para la vista general', 'Hoy estudiamos los fundamentos del álgebra lineal', 'Escriba las notas en el panel de la derecha', 'La página siguiente explica la dimensión del espacio', 'Este ejercicio debe simplificarse primero', 'Mire primero la fórmula de la pizarra', 'La demostración de este teorema tiene tres pasos', 'Después de la clase complete los ejercicios', 'Primero repasamos la conclusión de la clase anterior', 'Preste atención al signo en esta línea', 'La elección del sistema de coordenadas cambia el resultado', 'Este gráfico muestra el cambio del error', 'Queda claro este paso hasta aquí', 'Lo explicamos con un ejemplo concreto', 'El conjunto de datos ya fue anotado', 'El entrenamiento se divide en dos fases', 'Abra la página doce del documento', 'Este concepto se relaciona con la semana pasada', 'Antes de terminar resumimos tres puntos', 'La próxima clase haremos una prueba corta'],
  pt: ['O tamanho da rua é importante para a visão geral', 'Hoje estudamos os fundamentos da álgebra linear', 'Escreva as notas no painel da direita', 'A página seguinte explica a dimensão do espaço', 'Este exercício precisa ser simplificado primeiro', 'Olhe primeiro a fórmula no quadro', 'A demonstração deste teorema tem três passos', 'Depois da aula complete os exercícios do capítulo', 'Primeiro revemos a conclusão da aula anterior', 'Preste atenção ao sinal nesta linha', 'A escolha do sistema de coordenadas muda o resultado', 'Este gráfico mostra a variação do erro', 'Este passo está claro até aqui', 'Explicamos isso com um exemplo concreto', 'O conjunto de dados já foi anotado', 'O treino divide-se em duas fases', 'Abra a página doze do documento', 'Este conceito relaciona-se com a semana passada', 'Antes de terminar resumimos três pontos', 'Na próxima aula faremos um teste curto'],
  it: ['La dimensione della strada è importante per la visione d\'insieme', 'Oggi studiamo i fondamenti dell\'algebra lineare', 'Scrivete gli appunti nel pannello a destra', 'La pagina successiva spiega la dimensione dello spazio', 'Questo esercizio va prima semplificato', 'Guardate prima la formula sulla lavagna', 'La dimostrazione di questo teorema ha tre passi', 'Dopo la lezione completate gli esercizi', 'Prima riprendiamo la conclusione della lezione scorsa', 'Fate attenzione al segno in questa riga', 'La scelta del sistema di coordinate cambia il risultato', 'Questo grafico mostra la variazione dell\'errore', 'Questo passaggio è chiaro fin qui', 'Lo spieghiamo con un esempio concreto', 'L\'insieme di dati è già stato annotato', 'L\'addestramento si divide in due fasi', 'Aprite la pagina dodici del documento', 'Questo concetto è legato alla settimana scorsa', 'Prima di finire riassumiamo tre punti', 'La prossima lezione faremo una piccola verifica'],
  en: ['The size of the street matters for the overview', 'Today we study the basics of linear algebra', 'Please write the notes in the panel on the right', 'The next page explains the dimension of the space', 'This exercise must be simplified first', 'Look at the formula on the board first', 'The proof of this theorem has three steps', 'After class please finish the exercises', 'First we review the conclusion of the last class', 'Pay attention to the sign in this line', 'The choice of coordinates changes the result', 'This chart shows how the error changes', 'Is this step clear so far', 'We explain it with a concrete example', 'The data set has already been labeled', 'Training is split into two phases', 'Please open page twelve of the notes', 'This idea connects with last week', 'Before we finish we summarise three points', 'Next time we will have a short test'],
}

function srt(lines: readonly string[]): string {
  return lines.map((line, index) => `${index + 1}\n00:00:${String(index).padStart(2, '0')},000 --> 00:00:${String(index).padStart(2, '0')},500\n${line}\n`).join('\n')
}
function vtt(lines: readonly string[]): string {
  return `WEBVTT\n\n${lines.map((line, index) => `${index + 1}\n00:00:${String(index).padStart(2, '0')}.000 --> 00:00:${String(index).padStart(2, '0')}.500\n${line}\n`).join('\n')}`
}
function ass(lines: readonly string[]): string {
  const events = lines.map((line, index) => `Dialogue: 0,0:00:${String(index).padStart(2, '0')}.00,0:00:${String(index).padStart(2, '0')}.50,Default,,0,0,0,,${line}`).join('\n')
  return `[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${events}\n`
}

function encode(text: string, encoding: string): Buffer {
  if (encoding === 'utf-8') return Buffer.from(text, 'utf8')
  if (encoding === 'utf-8-bom') return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])
  if (encoding === 'utf-16le') return Buffer.from(text, 'utf16le')
  if (encoding === 'utf-16le-bom') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  if (encoding === 'utf-16be') {
    const bytes = Buffer.alloc(text.length * 2)
    for (let index = 0; index < text.length; index += 1) bytes.writeUInt16BE(text.charCodeAt(index), index * 2)
    return bytes
  }
  if (encoding === 'utf-16be-bom') {
    return Buffer.concat([Buffer.from([0xfe, 0xff]), encode(text, 'utf-16be')])
  }
  const iconv = encoding === 'gbk' ? 'GBK' : encoding === 'big5' ? 'BIG5' : encoding === 'shift_jis' ? 'SHIFT_JIS' : encoding === 'euc-kr' ? 'EUC-KR' : 'WINDOWS-1252'
  return execFileSync('iconv', ['-f', 'UTF-8', '-t', iconv], { input: text })
}

const GROUPS: { name: string; legacy: string; min: number }[] = [
  { name: 'zh-cn', legacy: 'gbk', min: 0.95 },
  { name: 'zh-tw', legacy: 'big5', min: 0.95 },
  { name: 'ja', legacy: 'shift_jis', min: 0.95 },
  { name: 'ko', legacy: 'euc-kr', min: 0.95 },
  { name: 'de', legacy: 'windows-1252', min: 0.95 },
  { name: 'fr', legacy: 'windows-1252', min: 0.95 },
  { name: 'es', legacy: 'windows-1252', min: 0.95 },
  { name: 'pt', legacy: 'windows-1252', min: 0.95 },
  { name: 'it', legacy: 'windows-1252', min: 0.95 },
  { name: 'en', legacy: 'windows-1252', min: 0.95 },
]

describe('subtitle encoding matrix', () => {
  for (const group of GROUPS) {
    it(`${group.name} decodes or refuses instead of mojibake`, () => {
      const lines = LINES[group.name] ?? []
      const formats = [
        ['srt', srt(lines)],
        ['vtt', vtt(lines)],
        ['ass', ass(lines)],
      ] as const
      const encodings = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16le-bom', 'utf-16be', 'utf-16be-bom', group.legacy]
      let correct = 0
      let total = 0
      for (const [extension, text] of formats) {
        for (const encoding of encodings) {
          total += 1
          const bytes = encode(text, encoding)
          try {
            const decoded = readSubtitleFile(bytes, undefined, `a.${extension}`)
            if (decoded.includes(lines[0] ?? '')) correct += 1
            else throw new Error(`${group.name} ${extension} ${encoding} -> ${[...decoded].filter(char => char.charCodeAt(0) > 127).slice(0, 8).join(' ')}`)
          } catch (error) {
            if (error instanceof MaterialStoreError && error.code === 'corrupt') correct += 1
            else throw error
          }
        }
      }
      expect(correct / total).toBeGreaterThanOrEqual(group.min)
    })
  }

  it('decodes a two-character GBK cue or rejects it', () => {
    const bytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
    let decoded: string | undefined
    try {
      decoded = readSubtitleFile(bytes)
    } catch (error) {
      expect(error).toMatchObject({ code: 'corrupt' })
      return
    }
    expect(decoded).toBe('你好')
  })
})
