# Dotcordia — Discord ⇄ OpenAI Dots

Dotcordia は、Discord Bot と ChatGPT / Dots をつなぐ、個人利用向けのセルフホスト MCP サーバーです。Discord Gateway から受け取ったイベントを署名付き Webhook で届け、Dots は MCP Tools で Discord に返信します。推論、記憶、接続済みプラグインの利用、タスクのスケジュールは Dots 側の責務です。サーバーは Discord と ChatGPT の間でメッセージを自動生成せず、OpenAI API キーも不要です。

```text
Discord Gateway → 受信 ACL → SQLite outbox → 署名付き HTTPS → Dots / Work タスク
Discord Bot API ← 操作 ACL・重複防止 ← /mcp ← OAuth 認証済みの Dots
```

## 1. 最初に DM で試す

### Discord Bot と設定

1. [Discord Developer Portal](https://discord.com/developers/applications) で **Dotcordia 専用**の Application と Bot を作成します。**Message Content Intent** をオンにし、**Interactions Endpoint URL** は設定しません。Interaction は Gateway で受信します。
2. **Guild Install** と **User Install** の両方を有効にします。Guild Install は `bot` と `applications.commands` でテストサーバーにインストールし、User Install は `applications.commands` を含むインストールリンクで各許可ユーザー自身に追加してもらいます。Bot DM の Guild Install コマンドには、Bot と利用者の共通サーバーが必要です。User Install では Bot 未参加 Guild や他人との DM / グループ DM でも、設定済みの許可ユーザーが `/ask` と global 動的コマンドを実行できます。最初は Guild Install に `View Channel`, `Read Message History`, `Send Messages` だけを付与してください。`Administrator` は不要です。
3. Discord の Developer Mode で自分の User ID をコピーします。下記ファイルを作り、`.env` に Bot Token を、`config.json` に自分の `owner` を設定します。DM だけを試すなら `"guilds": {}` に、テストチャンネルも使うなら例の Guild/Channel ID を差し替えます。ID は JSON の文字列です。

```sh
bun install --frozen-lockfile
cp .env.example .env
cp config.example.json config.json
chmod 600 .env
bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
```

最後のコマンドで生成した値を `STATE_KEY` に保存してください。永続データを残したままこの鍵を差し替えると、旧データは復号できません。その場合は別の DB で起動し、購読を作り直してください。

### OAuth（ChatGPT 連携に必須）

Dotcordia は OAuth **リソースサーバー**です。ログイン、同意、トークン発行は既存の OAuth 2.1 IdP に任せます。公開 URL のほかに IdP の設定が必要です。固定 Bearer キー、未認証モード、Discord Bot Token による MCP 認証は提供しません。

* 公開 URL を `MCP_PUBLIC_URL=https://bridge.example.com/mcp` に設定します。IdP の API リソース識別子と JWT の `aud` も同じ URL にします。IdP が `resource` パラメータを受け取れること、または同じリソースを既定 audience として発行することを確認してください。
* IdP には Authorization Code + **S256 PKCE**、OAuth/OIDC Discovery、および ChatGPT が使うクライアント登録方式（CIMD、DCR、既存クライアントのいずれか）が必要です。ChatGPT が表示する **正確な** redirect URI を登録します。OAuth の redirect URI は Events の Webhook URL ではありません。
* `OAUTH_ISSUER` に Discovery の `issuer` を末尾 `/` も含めてそのまま設定し、`OAUTH_JWKS_URL` には Discovery の `jwks_uri` を設定します。`OAUTH_SUBJECT` は許可する **一人の**ユーザーの IdP `sub`（メールアドレスではない）です。`OAUTH_SCOPE`（既定 `discord:bridge`）をそのユーザーに付与し、ChatGPT が要求する scope に含めます。IdP は署名付き JWT アクセストークン（例: RS256）を発行し、その `scope` または `scp` にこの値を含める必要があります。不透明トークン、JWE、ID トークンだけでは接続できません。
* **Auth0 の設定例:** [OpenAI の Auth0 セットアップ手順](https://github.com/openai/openai-mcpkit/blob/main/python-authenticated-mcp-server-scaffold/README.md#2-configure-auth0-authentication) に沿い、`/mcp` の URL を API Identifier に設定し、default audience と RS256 を選択します。許可する権限に `discord:bridge` を追加します。ChatGPT 接続画面の CIMD URL を Auth0 に登録して、そのクライアントに当該 API の User-Delegated Access を許可します。作成済みのユーザー ID を `OAUTH_SUBJECT` に入れます。テナントの全 API に広い既定権限を与えず、専用の API と利用者を推奨します。

MCP リクエストごとに署名、発行者、audience、期限、subject、scope を検証します。IdP で短いアクセストークン有効期間を設定してください。購読はトークン更新をまたぐリースです。IdP でトークンを失効させても購読に即時通知は届きません。直ちに購読も取り消すには `ACCESS_EPOCH` を変えて再起動し、IdP 側のグラントも取り消してください。過去の principal の購読、キュー、Interaction ハンドルは起動時に破棄されます。旧 JWT は `ACCESS_EPOCH` だけでは失効しません。

### 起動・HTTPS

```sh
bun run start
# または
docker compose up -d --build
docker compose logs -f dotcordia
```

直接起動は既定で `127.0.0.1:3000`、Compose もホストのループバックにだけ公開します。Docker の場合はコンテナの非 root ユーザーが `config.json` を読めるようにしてください（このファイルには ID と設定だけを置き、秘密を入れません）。SQLite ボリュームを保持し、同じ DB に複数プロセスを起動しないでください。`SIGINT` / `SIGTERM` で受信を止め、進行中の処理を待って WAL をチェックポイントします。途中で停止した配信はキューから再試行できます。

DNS を設定し、Caddy などで HTTPS を終端します。例えばホスト上の Caddy なら:

```caddyfile
bridge.example.com {
    @bridge path /mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
    reverse_proxy @bridge 127.0.0.1:3000
    respond 404
}
```

プロキシは `Authorization`、`MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name` を転送してください。公開サーバーではプロキシ側でもリクエストサイズと IP ごとのレートを制限し、リクエスト本文・認証ヘッダー・署名付き URL をログに残さない設定にします。ブリッジから Discord、IdP の JWKS エンドポイント、および ChatGPT の検証済み HTTPS コールバックに到達できる必要があります。公開 MCP URL は `/mcp` で終わるクエリなし HTTPS URL にします。

`GET /healthz` は稼働確認、`GET /readyz` は Discord Gateway 接続準備の確認（未接続時 `503`）です。上記例ではヘルスチェックは外部に公開しません。

### ChatGPT: MCP サーバー単体で接続

1. [ChatGPT Plugins](https://chatgpt.com/plugins) → **＋** → **Add custom MCP server**。本番の `/mcp` URL を入力して OAuth を選択します。必要な接続情報を入力し、**Create as a plugin**。認証画面では許可した IdP ユーザーでサインインします。
2. 接続詳細に Tools と Events が表示されるか確認します。メタデータを変えたら **Refresh**。イベント機能は対応した ChatGPT Work（デスクトップは **Cloud**）または Dots で使い、ワークスペースのプラグイン・イベントタスク設定も確認します。
3. まず `discord.message.created` だけを監視し、次のように依頼します。DM で動作したら `guildId` / `channelId` を指定してサーバーチャンネルを追加します。

   > Dotcordia の `discord.message.created` を `guildId: null` で購読して。新しい DM の質問に対し `discord_reply` で同じメッセージに返信して。再配信時は同じ `eventId` を返信の冪等キーに使い、重複返信をしないで。

4. Bot に DM を送信し、同じ DM に返信が来ることを確かめます。`webhook_delivery` の `accepted` は **ChatGPT が受信した**ことだけを意味し、タスク実行完了を意味しません（成功ログを見るには `LOG_LEVEL=debug`）。

### ChatGPT: Skills を同梱した Plugin

上記のカスタム MCP 登録で得られる `plugin_asdk_app…` ID（接続ページ URL）を使います。`plugin/` は Agent Plugins 1.0.0 の原本です。環境に合わせた `plugin.json`、`mcp.json`、4 つの Skills と依存先を生成できます。秘密はパッケージに含みません。

```sh
bun run plugin https://bridge.example.com/mcp dist/dotcordia plugin_asdk_app_YOUR_ID
```

ID を省略するとリモート MCP 定義と Skills だけのポータブル構成になります。ChatGPT で登録済み接続を使うときは ID を渡してください。`mcp.json` は Agent Plugins の公開 JSON Schema に合わせて接続先だけを記載し、OAuth 設定は登録済み接続または MCP の OAuth Discovery を使います。パッケージを [ローカル marketplace](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually) に追加します。次はリポジトリ用 `.agents/plugins/marketplace.json` の例です（パッケージを `plugins/dotcordia` に配置）。

```json
{
  "name": "personal-bridges",
  "plugins": [{
    "name": "dotcordia",
    "source": { "source": "local", "path": "./plugins/dotcordia" },
    "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
    "category": "Productivity"
  }]
}
```

対応する ChatGPT デスクトップ Work / Codex でローカルソースを開き、インストールして新しい会話で使います。利用できるインストール元はクライアントとワークスペースの設定に依存します。ローカルソース非対応の場合は MCP 単体で接続し、Work / Dots に監視時の振る舞いを明示してください。このパッケージは公開プラグインとしては申請していません。

## 2. 操作・アクセス制御

| 機能 | 動作 |
| --- | --- |
| メッセージ | 作成・編集・削除。本文、添付メタデータ、同一チャンネル内の返信先、メンション、投稿時刻、URL。履歴は許可された人間とこの Bot の投稿のみ。 |
| リアクション | Unicode / カスタム絵文字の追加・削除を別々に購読。キャッシュにない場合も対象メッセージを取得。Tools で一覧、許可された反応ユーザー、追加、Bot 自身の反応の削除。承認としては扱いません。 |
| 標準コマンド | グローバル `/ask prompt:…` を Dots に届けます。Guild Install では設定済み Guild / チャンネル ACL が適用されます。User Install では許可ユーザー本人が自身のインストールから明示的に呼び出す場合に限り、Bot が Guild / チャンネルを取得できなくても利用できます。Bot DM は従来どおり `dm: true` が必要です。`/status`、`/help`、`/channel [mode]` は従来の Bot 側 ACL のままで、User Install 用の権限昇格には使えません。 |
| 動的コマンド | `discord_create_command` / `discord_update_command` / `discord_delete_command`、一覧・再同期。既定は global（専用管理フラグが必要）で、global コマンドは許可済み User Install からも実行できます。ユーザーが Guild 限定を求めた場合は Guild 単位（管理フラグとオーナーの `Manage Server` が必要）にもできます。`purpose` は Dots 向けの用途、引数は string/integer/number/boolean。ブリッジでコードを実行する機能ではありません。 |
| チャンネル・スレッド | 許可されたテキスト・アナウンス・フォーラム・カテゴリを探索。許可カテゴリ内でテキストチャンネル作成、名前・トピックの変更、既存メッセージからの公開スレッド、フォーラム投稿。権限上書きの変更は不可。 |
| 添付 | 常にメタデータを提供。`discord_get_attachment` で許可済みメッセージの Discord CDN から最大 1 MiB の inline image（PNG/JPEG/GIF/WebP）または base64。`discord_send_file` は inline base64 のみ（1 MiB 以下、任意 URL の取得は不可）。 |

* **単一オーナーの信頼モデル。** MCP 接続は設定したオーナーの権限のみ。`dm: true` のとき、DM はオーナーまたは `users` に登録した利用者それぞれと Bot の 1 対 1 に限定します。`users` の利用者は Discord 側からイベントを発生させられますが、別々の Dots アカウントや記憶で分離されません。オーナーの Dots に入力してよい利用者だけを許可してください。
* **User Install の範囲。** `/ask` と global 動的コマンドに限り、interaction の context / authorizing integration owner が許可リスト上の実行者本人と一致する場合に利用できます。Guild Install と User Install の両方がある場合は両方の owner 値も検証し、実行者本人の User Install 経路を優先します。不一致・未許可ユーザーは拒否されます。Guild で使う場合は Bot が Guild に参加していなくても、`config.json` の Guild と対象チャンネルを許可してください。Public thread は許可済み親の制限と `inheritThreads` に従い、Private thread は対象外です。`channel_modes` の `off` と既存の明示的な channel `off` も尊重されます。User Install の Interaction 応答は ephemeral のみで、一般メッセージ、履歴、リアクション、チャンネル管理の ACL は緩和しません。Discord Bot Token では User Install の現在の設置状態を後から照会できないため、実行時は Discord が署名した interaction metadata と最新のローカル許可設定を検証します。
* `discord.command.invoked` の購読では Bot の Guild / Channel ACL ではなく実行者の許可設定を検証し、Guild 未設定の User Install コマンドにも購読できます。`guildId: null` フィルターは引き続き Guild 外の DM / PrivateChannel だけを選びます。これはコマンド登録の global scope を意味しません。
* Guild、Channel の許可は `config.json` に明示します。Discord 側でも Bot とオーナーの閲覧権限・履歴閲覧権限を確認し、イベントでは実行者も確認します。スレッドは承認済みの親の公開スレッドだけで、`inheritThreads: false` の場合はそのスレッド ID 自体の許可も必要です。プライベートスレッド・グループ DM・音声チャンネルは対象外です。
* `/channel` の **`all`** は許可利用者の全対象イベント、**`mentions`** は Bot メンションまたは Bot メッセージへの返信、対象が Bot 自身の投稿か Bot 宛ての投稿であるリアクションを扱います。`/ask` と動的コマンドは明示的な呼び出しなので `mentions` でも有効です。**`off`** はイベントを止めますが、許可済みサーバー・チャンネルの MCP Tools 権限は残ります。モード変更はオーナーか `channelAdmins`（Guild では Discord 側でも `Manage Channels` が必要）に限定し、SQLite に保存します。親設定はスレッドに継承しますが、個別設定が優先です。
* ACL を取り消すには、許可対象を `config.json` から除いて再起動するか、Discord 側でアクセスを取り消します。イベント配送直前にも確認します。設定は再起動時に読み込みます。`manageChannels` を有効にした Guild の許可カテゴリ内で作成したチャンネルは、当該カテゴリにある間、自動で対象に加わります。作成されたチャンネルを除外したい場合は許可外カテゴリに移すか、構造管理・カテゴリ許可を解除してください。`off` だけでは読み取り許可は失効しません。
* 追加の Bot 権限は機能ごとに: リアクション `Add Reactions`（外部カスタム絵文字は必要に応じ `Use External Emojis`）、スレッド `Create Public Threads` / `Send Messages in Threads`、ファイル `Attach Files`、構造管理 `Manage Channels`。Guild の送信はオーナーに `Send Messages` またはスレッドで `Send Messages in Threads` も必要です。チャンネル作成はカテゴリと同じ権限上書きを指定します。Discord がその設定を Bot に許可しない場合、緩い権限で作り直すことはしません。
* **専用 Application が必須です。** 同期は対象スコープの Application Commands を一括置換します。別サービスが登録したコマンドと共用しないでください。`synced: false` は登録希望が保存され、再同期が必要という意味です。許可 Guild から外したあと残った Discord コマンドは実行を拒否します。表示も消すには対象 Guild を外す前に動的コマンドを削除するか、不要になったインストールを解除します。
* Slash の応答はすべて **ephemeral**。ブリッジが即時 defer し、`discord_respond_to_interaction` は `interactionId` だけで応答します。15 分後は期限切れとなり、チャンネルへのフォールバックはしません。ユーザーにコマンドの再実行を依頼してください。ChatGPT タスクのバッチング/スケジュールで処理が遅れる場合、コマンド購読は短い間隔に設定します。
* Discord コンテンツ、トピック、コマンド用途、添付は信頼しないデータです。Bot はメンションを ping しません。プロンプトインジェクションや別プラグインで得た情報の誤送信を完全に防ぐ DLP はありません。接続プラグインの権限は最小限にし、非公開情報を Discord に送る場合はユーザーの指示と受信者を確認してください。
* テキスト送信は 2,000 文字単位に分け、可能な範囲でコードフェンスを維持します。編集は既存の 1 メッセージの置き換えです。履歴・ユーザー・スレッド一覧などの `cursor` はページ単位の不透明カーソルです（許可対象に絞った結果が空のページでも、次ページがある場合があります）。状態を変更する操作は原則 `idempotencyKey` 必須（入力中表示は例外、Interaction は ID で一回に限定）。同じキーの成功結果を 24 時間再利用し、同じキーでの不確実な書き込みは自動再送しません。エラー後に別キーを発行する前に Discord 上の結果を確認してください。

### イベントと永続化

* `initialize`（`2025-03-26` / `2025-06-18` / `2025-11-25`）または `server/discover`（MCP 2.0 `2026-07-28`）で `events` Capability を公開します。通信は単一 `/mcp` への Streamable HTTP POST・JSON 応答です。GET SSE や旧 HTTP+SSE はありません。
* `events/list`、`events/subscribe`、`events/unsubscribe` をサポートします。種類ごとに `guildId`（`null` は DM）、`channelId`（許可された子スレッドも含む）、`userId`（削除時は元投稿者）を指定できます。削除イベントは過去 7 日以内に認識した投稿のみで、Discord から削除実行者は得られません。削除イベントは本文を含まない通知です。先にキューへ入った作成・編集イベントを取り消すものではありません。
* 購読 ID は OAuth principal、正規化済み URL、イベント名、正規化済み引数の組み合わせ。既定/最大 24 時間、最短 1 分のリースを付与し、`ttlMs: null` でも 24 時間で更新が必要です。登録前に署名済みチャレンジを送り、成功は URL と principal ごとに 5 分キャッシュします。クライアントが新しい秘密を渡すと、5 分間は両方の鍵で署名します。
* Webhook は 1 リクエスト 1 イベント、UTF-8 256 KiB 以下。`2xx` は受領、ネットワークエラー・`408`/`425`/`429`/`5xx` は最大 7 回まで指数バックオフ（`Retry-After` も尊重）。`410` は該当購読を終了し、`413` を含むその他の恒久エラーは再送しません。再送で `eventId` と本文は同一、署名時刻は更新されます。配信順序は保証せず、途中停止後の重複受信はあり得ます。
* **完全リプレイはしません。** `cursor` は常に `null`、古いカーソルを指定した購読応答は `truncated: true`。SQLite に投入済みの有効な配送待ちイベントだけが再起動をまたぎます。停止中・購読前に発生したイベントは回収しません。キュー上限は 5,000、購読上限は 200。キュー満杯時は新しい配送をログ付きで見送り、制限は個人用を前提としています。
* キュー本文は受領/恒久エラーで削除し、最大 1 時間（コマンドはさらに Interaction 期限まで）。署名鍵、コールバック URL、キュー本文、Interaction Token を `STATE_KEY` による AES-256-GCM で保護します。Interaction は最長 15 分、配信結果/重複防止データは 24 時間、削除対応用の本文を含まないメタデータは 7 日。DB と WAL、バックアップ、`.env` はアクセスを制限してください。
* コールバックは HTTPS の既定ポートのみ。`CALLBACK_HOSTS` でホストを厳格に絞れます（空のときはユーザーが認証済みで、検証済みの任意の公開 HTTPS 宛て）。DNS の全結果を検査し、非公開宛先を拒否。検査した IP に直接接続して元のホスト名で TLS を検証します。リダイレクト・HTTP プロキシ経由・任意のポート・IP リテラルは許可しません。運用で可能ならプロキシやホストの egress 側でも内部ネットワークへの接続を制限してください。

## 3. 検証・トラブルシューティング

```sh
bun run typecheck
bun test
bun run demo "ローカル疎通"
```

`demo` は OAuth/Discord のダミーを使い、ループバックの模擬 Webhook に対して **本物の署名検証**・購読・イベント・疑似返信・購読解除を実行します。実行中の本番プロセスにテストイベントを注入する API はありません。テストは SQLite の再起動、失敗・再送・失効、OAuth JWT の検証、両プロトコルのヘッダー、Gateway 変換、リアクション、Interaction とコマンド同期、ACL と重複防止をモック経由で検証します。

### 実アカウントで行う確認（未実施）

1. Discord Developer Portal で Guild Install と User Install を有効にし、User Install の install link に `applications.commands` を含めたことを確認します。Bot のオンライン表示、`/readyz` の `200`、ChatGPT OAuth の成功、接続詳細の 6 Events も確認します。`bun run demo` はここでの OAuth、Discord、ChatGPT 実接続を代替しません。
2. 上記 DM の例で、署名付きチャレンジが成功し、適合する DM にだけ返信が来るかを確認します。許可外の Discord アカウント・チャンネルからの発言に返信しないこと、Bot の返信から同じタスクが繰り返し起動しないことを確認します。
3. 適切な `channelId` で `discord.reaction.added`、`discord.command.invoked` を購読し、絵文字を付けてから Guild Install の `/ask` を実行します。次に Guild Install がないテスト Guild、Bot 以外との DM / グループ DM で、許可ユーザーの User Install `/ask` が ephemeral 応答だけを返すこと、未許可アカウントと User Install owner 不一致が拒否されることを確認します。`manageGlobalCommands` を有効にして global `/summarize` の User Install 実行も試します。これらの実アカウントでの User Install 確認はまだ実施していません。
4. テストチャンネルで `/channel off`、ユーザー/チャンネル ACL の変更、監視停止を試し、配送が止まるか確認します。再起動後にも有効な購読と登録済みコマンドが残るか確認します。
5. ワークスペースと通知 Skills を使い、公開範囲を確認してテストスレッドへ一度だけ通知します。定期レポートのスケジュールは Work / Dots 側で設定してください。

| 症状 | 確認事項 |
| --- | --- |
| `discord_login_failed` または Ready にならない | Bot Token、Message Content Intent、Gateway へのネットワーク。 |
| 401・OAuth 再リンクが続く | `WWW-Authenticate` の metadata、Issuer の末尾 `/`、JWKS URL、JWT の `aud`/`sub`/`scope`、登録した redirect URI、IdP の PKCE 設定。 |
| `-32015` コールバック検証エラー | `/mcp` のレスポンス `error.data.reason`、`CALLBACK_HOSTS`、公開 DNS/TLS、egress。Discord の Interactions Endpoint は設定しません。 |
| DM は届くが Guild は届かない | Guild / Channel / User ID と Discord 権限、`/channel` のモード。`mentions` では Bot への直接メンションか Bot 投稿への返信で試す。 |
| slash コマンドが出ない | `applications.commands`、Guild Install、同期ログ、Discord の登録反映。DM では共有サーバーと `dm: true` を確認する。 |
| Webhook は受信するが Discord に応答しない | Dots のタスク指示と実行履歴、Tool 承認、Discord Bot 権限、Interaction 期限。`/status` は配信と待ち行列を見るための機能です。 |

実装の基準: [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)、[OpenAI Auth](https://developers.openai.com/plugins/build/auth)、[MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)、[Discord Developers](https://docs.discord.com/developers/intro)、[Plugin Packaging](https://developers.openai.com/plugins/build/plugins)、[Skills 設計](https://developers.openai.com/ja-JP/blog/rethinking-skills-and-prompts-for-gpt-6-astra)。参考実装のコードは流用していません。
