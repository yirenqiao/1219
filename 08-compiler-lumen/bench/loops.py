total = 0
i = 0
while i < 3000000:
    total += i % 7 * 3
    i += 1
acc = 0.0
for k in range(2000000):
    acc += k * 0.5
print(total, acc)
