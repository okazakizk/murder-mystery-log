# マダミス記録 リンク検索Worker セットアップ手順

静的版マダミス記録の「リンクを探す」機能の窓口になる Cloudflare Worker です。
シナリオ名を受け取り、Tavily（Web検索）と Groq（AI判定）で商品ページ候補を返します。
APIキーはこのWorkerのSecretにだけ置き、配布するページには含まれません。

## 用意するもの
- Tavily の APIキー（無料プランで月1,000検索まで。カード不要）
  https://app.tavily.com でアカウント作成 → API Keys から発行
- Groq の APIキー（既存のものがあれば流用可。無くても検索は動きますが、AI判定なしになります）
- アクセストークン（自分で決める合言葉。アプリ側の設定にも同じものを入れます）

## 手順
1. このフォルダをPCに置き、ターミナルで開く。
2. `npx wrangler login`（初回のみ）
3. Secretを3つ登録する（値は画面の指示に従って貼る。チャット等に貼らないこと）:
   - `npx wrangler secret put TAVILY_API_KEY`
   - `npx wrangler secret put GROQ_API_KEY`（使う場合）
   - `npx wrangler secret put APP_ACCESS_TOKEN`（自分で決めた合言葉）
4. `npx wrangler deploy`
5. 表示されたURL（https://madamis-link-search.<あなた>.workers.dev）を控える。
6. マダミス記録アプリの設定に、Worker URL とアクセストークンを入力する。

## 更新方法（v1.1.0：検索の高速化）
1. このフォルダの中身を、既存の `madamis-link-worker` フォルダに上書きコピーする（フォルダ名は変えない）
2. そのフォルダで PowerShell を開き、`npx.cmd wrangler deploy` を実行する
3. Secret の登録し直しは不要（前回の設定がそのまま使われます）
変更内容：検索を並行実行に変更、検索クエリを最大2つに削減、同じタイトルの再検索はキャッシュ（最大7日）から返すようにして高速化。

## 注意
- wrangler.toml の ALLOWED_ORIGINS は、アプリを置く場所（GitHub PagesのURL）に合わせてあります。PagesのURLが違う場合は書き換えてからデプロイしてください。
- このWorkerは新規作成用です。既存の voice-ai-chat Worker とは別物で、上書きしません。
- テスト: `npm test`（スコア計算などの単体テスト）
