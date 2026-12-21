"""毎日の深掘り PR を自動でマージしてよいか決める（.github/workflows/auto-merge-daily.yml から）。

  python3 scripts/auto_merge_scope.py <PRのブランチ名> <「状態<TAB>ファイル名」の一覧>
- 定期タスクのブランチで、変わったのが下のデータだけなら auto=true。削除や名前の変更があれば人が見る。
"""
import os, re, sys

BRANCH = re.compile(r"claude/(deep|topic)-daily-[\w-]+")
DATA = re.compile(r"data/(deep|topic|groupco)/[\w.-]+\.(json|md|txt)|data/onto/vocab\.json")


def reasons(branch, files):
    if not BRANCH.fullmatch(branch):
        return ["毎日の深掘りのブランチではない"]
    if not files:
        return ["変わったファイルが無い"]
    out = [f"データ以外のファイル: {f}" for _, f in files if not DATA.fullmatch(f)]
    return out + [f"追加・更新以外の変更（{s}）: {f}" for s, f in files if s not in ("added", "modified")]


def main():
    branch, path = sys.argv[1:3]
    files = [tuple(x.split("\t", 1)) for x in open(path, encoding="utf-8").read().splitlines() if x]
    why = reasons(branch, files)
    print("自動マージの対象（点検に通ればマージ）" if not why else "自動マージしない:\n" + "\n".join(f"- {w}" for w in why))
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as o:
            o.write(f"auto={'false' if why else 'true'}\n")


if __name__ == "__main__":
    main()
