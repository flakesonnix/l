/* Cooperative tasks: spawned work runs when the current task yields or blocks in a join.
   The shared buffer records the order in which the tasks take their turns. */
module examples.tasks;

static int notes[6];
static int count = 0;

void ping(int tag) {
    notes[count++] = tag;
    yield;
    notes[count++] = tag + 10;
}

int main() {
    int first = spawn ping(1);
    int second = spawn ping(2);
    notes[count++] = 0;
    yield;
    join ping(first);
    join ping(second);
    notes[count++] = 3;
    if (notes[0] == 0 && notes[1] == 1 && notes[2] == 2 && notes[3] == 11 && notes[4] == 12 && notes[5] == 3) {
        return 42;
    }
    return 1;
}
