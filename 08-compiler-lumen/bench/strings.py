parts = []
for i in range(200000):
    parts.append(f"item{i}")
joined = ",".join(parts)
pieces = joined.split(",")
s = ""
for i in range(20000):
    s += "ab"
up = 0
for p in pieces:
    if p.endswith("7"):
        up += len(p)
print(len(joined), len(pieces), len(s), up)
