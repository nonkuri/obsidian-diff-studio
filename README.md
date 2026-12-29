# Diff Studio

Obsidian デスクトップ版で、前の版を見ながら日本語原稿を推敲するプラグインです。版ごとに通常の Markdown ファイルを使います。

Diff Studio compares a Japanese manuscript with its previous draft and lets you keep editing the latest draft while the diff stays open. Drafts are ordinary Markdown files in the same folder, told apart by their file names (for example `Chapter 3 ver001.md`). The diff understands Japanese text: it compares by character, word or sentence, and keeps ruby, emphasis marks and punctuation runs such as `……` together. Older drafts are always read-only. The interface is in Japanese.

## 導入

Obsidian 1.15.1 以降のデスクトップ版で使用します。

- コミュニティプラグインから導入する場合: 設定の「コミュニティプラグイン」で「閲覧」を押し、Diff Studio を検索してインストールし、有効にします。
- 手動で導入する場合: [Releases](https://github.com/nonkuri/obsidian-diff-studio/releases) から `main.js`、`manifest.json`、`styles.css` を取得し、Vault の `.obsidian/plugins/diff-studio/` に置きます。Obsidian を再起動し、コミュニティプラグインの一覧で Diff Studio を有効にします。

## 最初の比較

1. 原稿 `第3章.md` を右クリックして「次の版を作成」を選びます。既定では、同じフォルダに `第3章 ver001.md` が複製され、比較画面が開きます。
2. 左に基準版の `第3章 ver001.md`、右に執筆を続ける `第3章.md` が表示されます。後から比較を開くには、`第3章.md` を右クリックして「前の版と比較」を選びます。
3. 通常エディタにも同じ原稿が開いている間は、そちらで編集します。通常エディタと差分画面のどちらをスクロールしても、もう一方に対応する段落が表示されます。差分画面で直接書きたいときは「通常エディタを閉じてここで編集する」を押します。新しい版がある原稿は読み取り専用です。
4. 画面上部の凡例で色の意味を確認し、↑ と ↓ で変更を移動します。粒度は「文字」「単語」「文」から選べます。「この変更を元に戻す」はカーソル位置の連続した変更を編集中の原稿だけに反映します。コマンドには Obsidian の設定からホットキーを割り当てられます。
5. 改稿の区切りでもう一度「次の版を作成」を実行すると、`第3章 ver002.md` が新しい基準版になります。編集する原稿は引き続き `第3章.md` です。

## 設定と保存

- 差分画面の ⚙ →「表示」→「表示モード」で「自動」「左右表示」「インライン表示」を選べます。既定の「自動」では、差分画面の幅が切替幅（既定 700 px）未満になるとインライン表示に切り替わります。切替幅を 0 にすると「自動」では常に左右表示になります。
- 「左右表示」と「インライン表示」は画面の幅にかかわらず選んだ表示を維持します。インライン表示では、削除した部分が本文中に取り消し線付きで表示されます。
- 最新版を左に置くには、差分画面の ⚙ →「表示」→「左右を入れ替える」をオンにします。開いている比較画面にもすぐ反映されます。インライン表示には影響しません。
- 基準版と、最新版ではない比較対象はどちら側でも読み取り専用です。本文はドラッグで範囲を選択し、Ctrl+C（macOS では ⌘C）でコピーできます。
- 既定の命名規則は `{原稿名} ver{番号:3}` です。設定でひな形を追加し、ファイル名とフォルダの確認欄で判定結果を確認できます。正規表現は拡張子を除く名前に適用し、`base` と `ver` の名前付きグループを使います。
- 「版の印がないファイル」の既定値は「最新として扱う」です。以前の設定は更新後も維持されます。変更するには ⚙ →「命名規則」を開きます。
- UTF-8 の原稿を扱います。比較のための正規化は保存内容に影響しません。直接編集では、既定で最後の入力から 1 秒後に自動保存します。
- 競合や保存失敗が起きた場合は自動保存を停止します。未保存の内容があるときは同じフォルダに `【退避】` で始まるファイルを作ります。警告が出たら内容を確認し、必要に応じて「別名で保存する」を選んでください。退避先にも書き込めない場合は、閉じる前に原稿をコピーして保護してください。
- 強制終了時の最後の入力や、プラグインを無効化した瞬間に進行中の書き込みについては、完了を保証できません。プラグインの無効化前には保存状態を確認してください。

## 開発と検証

Node.js 24 で検証しています。

```sh
npm ci
npm run lint
npm run build
npm test
npm run test:obsidian
```

最後のコマンドはデスクトップ版 Obsidian を別プロファイルで起動し、一時 Vault にビルド済みのプラグインとテスト用原稿を作成します。Windows のユーザー別インストール先以外を使う場合は、環境変数 `OBSIDIAN_EXE` に実行ファイルを指定します。テスト用ディレクトリは OS の一時フォルダに `diff-studio-` で始まる名前で作成されます。

[仕様書と技術検証の記録](docs/SPEC.md) を参照してください。

### リリース

1. `npm version patch`（または `minor`、`major`）を実行します。`manifest.json` と `versions.json` の版番号が更新され、`v` の付かないタグ（例 `0.1.1`）が作られます。
2. `git push --follow-tags` でタグを送ると、GitHub Actions が lint・テスト・ビルドを実行し、`main.js`、`manifest.json`、`styles.css` を添付した下書きのリリースを作ります。
3. GitHub でリリースノートを書き、公開します。

リポジトリの Settings → Actions → General → Workflow permissions は「Read and write permissions」にしてください。

## 通信とデータの扱い

- ネットワーク通信は行いません。テレメトリ（利用状況の送信）もありません。
- 読み書きするのは Vault 内のファイルだけです。原稿の保存、次の版の作成、競合時の `【退避】` ファイルの作成と、解消後のゴミ箱への移動を行います。ゴミ箱の扱いは Obsidian の設定に従います。
- 設定はプラグインのフォルダの `data.json` に保存されます。

## ライセンス

[MIT License](LICENSE) です。`main.js` には [diff](https://github.com/kpdecker/jsdiff)（BSD-3-Clause）と CodeMirror 関連のパッケージ（MIT）を同梱しており、それぞれのライセンス文を `main.js` の先頭に収録しています。
