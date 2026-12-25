"""PR を自動でマージしてよいか決める（.github/workflows/auto-merge-daily.yml から）。

  python3 scripts/auto_merge_scope.py <PRのブランチ名> <「状態<TAB>ファイル名」の一覧> [PRの変更ファイル数]
- claude/ のブランチで、変わったのが画面のコード・データ・説明だけなら auto=true
  （2026-12-22 に毎日の深掘り、2026-12-25 に画面のコードを変える PR も、ユーザーの了承で対象にした）。
- 次は人が見る: scripts/ と .github/（データの取得と点検・自動マージの仕組みそのもの）、vendor/、削除や名前の変更。
"""
import os, re, sys

BRANCH = re.compile(r"claude/[\w./-]+")
SITE = re.compile(r"[\w-]+\.(js|html|css|svg|md)|og/[\w.-]+|data/[\w./-]+\.(json|md|txt)")


def reasons(branch, files, total=None):
    if not BRANCH.fullmatch(branch):
        return ["claude/ のブランチではない"]
    if not files:
        return ["変わったファイルが無い"]
    if total is not None and total != len(files):
        return [f"変わったファイルが多すぎて全部は確かめられない（{total}件のうち{len(files)}件）"]
    out = [f"画面・データ以外のファイル: {f}" for _, f in files if not SITE.fullmatch(f)]
    return out + [f"追加・更新以外の変更（{s}）: {f}" for s, f in files if s not in ("added", "modified")]


def main():
    branch, path = sys.argv[1:3]
    files = [tuple(x.split("\t", 1)) for x in open(path, encoding="utf-8").read().splitlines() if x]
    why = reasons(branch, files, int(sys.argv[3]) if len(sys.argv) > 3 else None)
    print("自動マージの対象（点検に通ればマージ）" if not why else "自動マージしない:\n" + "\n".join(f"- {w}" for w in why))
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as o:
            o.write(f"auto={'false' if why else 'true'}\n")


if __name__ == "__main__":
    main()
