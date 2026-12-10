# SubDesk 字幕工作台

在自己電腦上跑的字幕工具：影片丟進去 → ElevenLabs Scribe 逐字辨識（每個中文字都有自己的時間）→ 自動斷句 → 在網頁上邊看畫面邊改 → 匯出 SRT / VTT / ASS / 逐字稿，或直接燒錄成 MP4。

## 啟動

1. 安裝 [Python 3.10 以上](https://www.python.org/downloads/)（安裝時勾選 **Add python.exe to PATH**）。
2. 點兩下 `start.bat`。第一次會自動安裝套件，之後會自動開啟瀏覽器 `http://127.0.0.1:8765`。
3. 右上角「設定」貼上 **ElevenLabs API Key**（elevenlabs.io → Developers → API Keys，需要 Speech to Text 權限）。

沒有 Key 也可以先按首頁的「先開個示範專案試介面」。

### 翻譯、時間戳（選用，預設用 Google Gemini）

到 [Google AI Studio](https://aistudio.google.com/) → Get API key 建立一把 Key（免費額度通常夠用），貼到「設定」的 Gemini API Key。模型預設 `gemini-flash-latest`，會自動用最新的 Flash。

也可以在「設定」切換成 Claude（填 Anthropic API Key，或在終端機執行 `ant auth login`）。

## 編輯快捷鍵

| 按鍵 | 功能 |
|---|---|
| 空白鍵 | 播放 / 暫停 |
| B | 在播放位置剪開這句 |
| M | 跟下一句合併 |
| N | 在播放位置新增一句 |
| Enter | 改字（Tab 跳下一句） |
| 改字時 Enter | 在游標處剪開，時間依逐字時間自動算 |
| 改字時句首 Backspace／句尾 Delete | 跟上一句／下一句合併 |
| ← / → | 前後一格畫面（Shift：一秒） |
| ↑ / ↓ | 上一句 / 下一句 |
| , / . | 整句往前 / 往後挪一格（< / > 挪 10 格） |
| [ / ] | 開始 / 結束設在播放位置 |
| Ctrl+Z / Ctrl+Shift+Z | 復原 / 重做 |

波形下方的字幕區塊可以直接拖拉邊緣調時間；開著「切點偵測」會自動吸到沒聲音的地方。影片上的字幕可以上下拖曳調整高度。

## 資料放哪裡

- `data/projects/<專案>`：抽出的聲音、波形、辨識結果、字幕（自動存檔）
- `data/config.json`：API Key 和詞庫
- `data/fonts`：上傳的字型

原始影片不會被複製，播放時直接讀你電腦上的檔案（Chrome / Edge 會記住位置，下次按「載入上次的影片」即可）。

## 費用參考

ElevenLabs 依辨識的音訊長度計費，每月 3 小時影片約 NT$25–50（依方案）；使用「我的詞庫」專有名詞會多約 20%。翻譯、時間戳依 Gemini（或 Claude）的用量計費，不用就不花錢。
