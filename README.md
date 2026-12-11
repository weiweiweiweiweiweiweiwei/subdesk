# SubDesk 字幕工作台

在自己電腦上跑的字幕工具：影片丟進去 → ElevenLabs Scribe 逐字辨識（每個中文字都有自己的時間）→ 自動斷句 → 在網頁上邊看畫面邊改 → 匯出 SRT / VTT / ASS / 逐字稿，或直接燒錄成 MP4。

> **自備 API Key**：這個工具不提供任何 Key，也不會收費。每個人都要用自己的帳號申請 Key，貼到右上角「設定」：
>
> | 用途 | 服務 | 申請 | 必要嗎 |
> |---|---|---|---|
> | 語音辨識 | ElevenLabs | elevenlabs.io → Developers → API Keys（以 `sk_` 開頭，需開啟 Speech to Text） | 必要 |
> | 翻譯、時間戳 | Google Gemini | [aistudio.google.com](https://aistudio.google.com/) → Get API key | 選用 |
> | 翻譯、時間戳（替代） | Anthropic Claude | Claude Console，或執行 `ant auth login` | 選用 |
>
> Key 只存在你自己電腦的 `data/config.json`，程式只在本機 `127.0.0.1` 執行，影片不會上傳，只有聲音會送到 ElevenLabs 辨識。費用由各服務直接向你的帳號收取。

## 啟動

1. 安裝 [Python 3.10 以上](https://www.python.org/downloads/)（安裝時勾選 **Add python.exe to PATH**）。
2. 第一次點兩下 `start.bat`：自動安裝套件並開啟瀏覽器 `http://127.0.0.1:8765`。
3. 點兩下 `make-shortcut.bat` 在桌面建立「SubDesk」捷徑。之後都從捷徑開：**不會出現黑色終端機視窗**，程式在背景執行；已經開著的話只會打開網頁。
4. 右上角「設定」貼上 **ElevenLabs API Key**（elevenlabs.io → Developers → API Keys，需要 Speech to Text 權限）。

要完全關掉背景程式：「設定」最下面的「關閉 SubDesk」。背景執行的訊息記錄在 `data/server.log`。

沒有 Key 也可以先按首頁的「先開個示範專案試介面」。

### 換電腦

從 GitHub 下載（或 `git clone`）後照上面步驟做一次即可。`data/`（Key、專案、字型）不會上傳到 GitHub，要搬專案就把整個 `data` 資料夾複製過去。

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

## 授權

MIT License，詳見 [LICENSE](LICENSE)。可以自由使用、修改、轉發，商用也可以，只要保留版權聲明。
