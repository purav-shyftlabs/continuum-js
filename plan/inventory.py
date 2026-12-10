import ast, json, os, re, sys, collections
root = sys.argv[1]
src = os.path.join(root, "src")
STD = set(sys.stdlib_module_names)
out = []
for dp, dn, fn in os.walk(src):
    dn[:] = [d for d in dn if d != "__pycache__"]
    for f in sorted(fn):
        if not f.endswith(".py"): continue
        p = os.path.join(dp, f); rel = os.path.relpath(p, src)
        text = open(p).read(); lines = text.count("\n")
        try: tree = ast.parse(text)
        except SyntaxError: tree = None
        classes, funcs, third, internal = [], [], set(), set()
        if tree:
            for n in tree.body:
                if isinstance(n, ast.ClassDef): classes.append(n.name)
                elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)): funcs.append(n.name)
            for n in ast.walk(tree):
                mods = []
                if isinstance(n, ast.Import): mods = [a.name for a in n.names]
                elif isinstance(n, ast.ImportFrom):
                    if n.level: internal.add("." * n.level + (n.module or "")); continue
                    mods = [n.module or ""]
                for m in mods:
                    top = m.split(".")[0]
                    if top == "continuum": internal.add(m)
                    elif top and top not in STD: third.add(top)
        out.append(dict(file=rel, lines=lines, classes=classes, functions=funcs, third_party=sorted(third), internal=sorted(internal)))
json.dump(out, open(sys.argv[2], "w"), indent=1)
print(len(out), "files", sum(o["lines"] for o in out), "lines")
