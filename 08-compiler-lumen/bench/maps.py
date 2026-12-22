m = {}
for i in range(300000):
    m[i] = i * 2
hits = 0
for i in range(300000):
    if m.get(i * 3 % 300000) is not None:
        hits += 1
for i in range(300000):
    if i % 3 != 0:
        del m[i]
words = {}
for i in range(200000):
    k = f"w{i % 5000}"
    words[k] = words.get(k, 0) + 1
print(hits, len(m), len(words), words["w42"])
