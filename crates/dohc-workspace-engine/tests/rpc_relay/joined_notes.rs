//! What a person is asked after two computers changed one note apart.

use super::offline_typing::{Computer, page};
use super::*;

/// How one computer changes the note: typed in its open page, or saved to the
/// file by another program.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Page,
    File,
}
use Way::{File, Page};

impl Computer {
    async fn change(&mut self, way: Way, text: &str) {
        match way {
            Page => self.edit_live(|state| page(state, text)).await,
            File => self.save_file(text).await,
        }
    }

    async fn sync(&mut self, relay: &FakeRelay) {
        self.push(relay).await;
        self.pull().await;
    }

    async fn asked(&mut self) -> Vec<Value> {
        self.call("conflicts.list", json!({})).await["conflicts"]
            .as_array()
            .unwrap()
            .clone()
    }
}

/// Two computers hold `base`, change it apart, and sync until nothing is left
/// to send. With `a_first`, A sends its change before B does.
async fn changed_apart(
    base: &str,
    changes: [(Way, &str); 2],
    a_first: bool,
) -> (FakeRelay, [Computer; 2], [String; 2]) {
    let relay = FakeRelay::start(RelayState::default());
    let mut b = Computer::new(&relay).await;
    b.change(Page, base).await;
    b.push(&relay).await;
    let mut a = Computer::new(&relay).await;
    a.pull().await;
    a.change(changes[0].0, changes[0].1).await;
    b.change(changes[1].0, changes[1].1).await;
    let own = [a.file(), b.file()];
    if a_first {
        a.push(&relay).await;
    } else {
        b.push(&relay).await;
    }
    for _ in 0..3 {
        a.sync(&relay).await;
        b.sync(&relay).await;
    }
    (relay, [a, b], own)
}

const ALL_WAYS: [[Way; 2]; 4] = [[File, File], [Page, File], [File, Page], [Page, Page]];

/// Who is asked after A and B changed `base` to `mine` and `other` apart, in
/// each way and order. Both computers end with one text, `joined` holds it, and
/// a question says where the asked computer's own text is.
async fn expect(name: &str, texts: [&str; 3], clash: bool, joined: &[&str]) {
    let mut cases = tokio::task::JoinSet::new();
    for ways in ALL_WAYS {
        // Two saved files ask on both computers, so both orders count there.
        let orders = if ways == [File, File] {
            &[false, true][..]
        } else {
            &[false]
        };
        for &a_first in orders {
            let case = format!("{name}, {ways:?}, A first {a_first}");
            let texts = texts.map(str::to_owned);
            let joined: Vec<String> = joined.iter().map(|text| text.to_string()).collect();
            cases.spawn(async move { expect_way(case, ways, a_first, texts, clash, joined).await });
        }
    }
    while let Some(case) = cases.join_next().await {
        case.unwrap();
    }
}

async fn expect_way(
    case: String,
    ways: [Way; 2],
    a_first: bool,
    [base, mine, other]: [String; 3],
    clash: bool,
    joined: Vec<String>,
) {
    let changes = [(ways[0], mine.as_str()), (ways[1], other.as_str())];
    let (_relay, mut computers, own) = changed_apart(&base, changes, a_first).await;
    let [a, b] = &computers;
    assert_eq!(a.file(), b.file(), "{case}");
    assert!(joined.contains(&a.file()), "{case}: {:?}", a.file());
    for (at, computer) in computers.iter_mut().enumerate() {
        // The other computer's change asks here when it was a file.
        let asks = clash && ways[1 - at] == File;
        let asked = computer.asked().await;
        assert_eq!(asked.len(), usize::from(asks), "{case}, computer {at}");
        assert!(computer.has_in_history(&own[at]).await, "{case}");
        for question in asked {
            let join = question["review"]["ownTextMomentId"].clone();
            let history = computer.history().await;
            let join = history.iter().find(|moment| moment["momentId"] == join);
            let before = &join.expect("the join is in History")["beforeText"];
            assert_eq!(before.as_str(), Some(own[at].as_str()), "{case}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changes_of_other_words_join_without_a_question() {
    let table = |hotel: &str, train: &str| {
        format!("| Item | Cost |\n| --- | --- |\n| Hotel | {hotel} |\n| Train | {train} |\n")
    };
    let aligned = "| Item  | Cost |\n| ----- | ---- |\n| Hotel | 135  |\n| Train | 95   |\n";
    for (name, texts, joined) in [
        (
            "other words of a line",
            [
                "Meet at nine by the gate.\n",
                "Meet at ten by the gate.\n",
                "Meet at nine by the station.\n",
            ],
            vec!["Meet at ten by the station.\n"],
        ),
        (
            "sentences at a line's end",
            [
                "Dinner is at seven.\n",
                "Dinner is at seven. Ana brings snacks.\n",
                "Dinner is at seven. Bo drives.\n",
            ],
            vec![
                "Dinner is at seven. Ana brings snacks. Bo drives.\n",
                "Dinner is at seven. Bo drives. Ana brings snacks.\n",
            ],
        ),
        (
            "a heading",
            [
                "# Trip to Rome\n\nMay.\n",
                "# Trip to Lisbon\n\nMay.\n",
                "# Weekend in Rome\n\nMay.\n",
            ],
            vec!["# Weekend in Lisbon\n\nMay.\n"],
        ),
        (
            "two last items",
            [
                "- Milk\n- Rice\n",
                "- Milk\n- Rice\n- Eggs\n",
                "- Milk\n- Rice\n- Bread\n",
            ],
            vec![
                "- Milk\n- Rice\n- Eggs\n- Bread\n",
                "- Milk\n- Rice\n- Bread\n- Eggs\n",
            ],
        ),
        (
            "a to-do ticked and reworded",
            [
                "- [ ] Book flight\n- [ ] Pack\n",
                "- [x] Book flight\n- [ ] Pack\n",
                "- [ ] Book the early flight\n- [ ] Pack\n",
            ],
            vec!["- [x] Book the early flight\n- [ ] Pack\n"],
        ),
        (
            "other lines",
            [
                "# Plan\n\nOne.\n\nTwo.\n\nThree.\n",
                "# Plan\n\nOne.\n\nTwo, mine.\n\nThree.\n",
                "# Plan for May\n\nOne.\n\nTwo.\n\nThree, saved.\n",
            ],
            vec!["# Plan for May\n\nOne.\n\nTwo, mine.\n\nThree, saved.\n"],
        ),
        (
            "other cells",
            [
                &table("120", "80"),
                &table("135", "80"),
                &table("120", "95"),
            ],
            vec![aligned],
        ),
        (
            "other words of Chinese",
            [
                "我们九点在门口见面。\n",
                "我们十点在门口见面。\n",
                "我们九点在车站见面。\n",
            ],
            vec!["我们十点在车站见面。\n"],
        ),
    ] {
        expect(name, texts, false, &joined).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changes_of_the_same_words_ask_and_point_to_your_own_text() {
    let rewritten = "Stay close to the old station: a calm place. Breakfast is served until ten.";
    let long =
        "The hotel is near the old station. It has a quiet courtyard. Breakfast ends at ten.";
    let mine = long.replace("courtyard", "courtyard with trees");
    let left = format!("&#32;with trees{rewritten}\n");
    let table = |cost: &str| format!("| Item | Cost |\n| --- | --- |\n| Hotel | {cost} |\n");
    let costs = |cost: &str| format!("| Item  | Cost |\n| ----- | ---- |\n| Hotel | {cost} |\n");
    for (name, texts, joined) in [
        (
            "the same word",
            [
                "Bring a big suitcase.\n",
                "Bring a small bag.\n",
                "Bring a large backpack.\n",
            ],
            vec![
                "Bring a small baglarge backpack.\n",
                "Bring a large backpacksmall bag.\n",
            ],
        ),
        (
            "words added at one place",
            [
                "- Buy milk\n",
                "- Buy oat milk\n",
                "- Buy two pints of milk\n",
            ],
            vec![
                "- Buy oat two pints of milk\n",
                "- Buy two pints of oat milk\n",
            ],
        ),
        (
            "one cell",
            [&table("120"), &table("135"), &table("99")],
            vec![&costs("3599"), &costs("9935")],
        ),
        (
            "a rewritten paragraph",
            [
                &format!("{long}\n"),
                &format!("{mine}\n"),
                &format!("{rewritten}\n"),
            ],
            vec![left.as_str()],
        ),
        (
            "characters of Chinese that touch",
            ["我们九点见面。\n", "我们十点见面。\n", "我们九分见面。\n"],
            vec!["我们十分见面。\n"],
        ),
    ] {
        expect(name, texts, true, &joined).await;
    }
}

/// One value of a setting wins, so only one of two saved files still differs
/// from the note. Its computer is told, and the other's holds its own value.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_setting_given_two_values_asks_on_the_computer_that_kept_its_own() {
    for texts in [
        [
            "# Rome\n\nMay.\n",
            "## Rome\n\nMay.\n",
            "### Rome\n\nMay.\n",
        ],
        [
            "See [Map](https://a.example) now.\n",
            "See [Map](https://b.example) now.\n",
            "See [Map](https://c.example) now.\n",
        ],
        [
            "> [!note] Red\n> cat\n",
            "> [!note] Blue\n> cat\n",
            "> [!note] Green\n> cat\n",
        ],
    ] {
        for a_first in [false, true] {
            let changes = [(File, texts[1]), (File, texts[2])];
            let (_relay, [mut a, mut b], own) = changed_apart(texts[0], changes, a_first).await;
            assert_eq!(a.file(), b.file());
            let kept = [a.file() == own[0], b.file() == own[1]];
            let asked = [a.asked().await.len() == 1, b.asked().await.len() == 1];
            assert_eq!((kept, asked), (asked, kept), "{texts:?}");
            assert_ne!(asked[0], asked[1]);
        }
    }
}

/// Three computers change a line each. A clash with one of them asks about it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_computers_are_asked_only_about_the_words_that_clash() {
    for (third, whole, asks) in [
        ("One.\n\nTwo.\n\nThree, c.\n", true, 0),
        ("One.\n\nTwo by c.\n\nThree.\n", false, 1),
    ] {
        let relay = FakeRelay::start(RelayState::default());
        let mut b = Computer::new(&relay).await;
        b.change(Page, "One.\n\nTwo.\n\nThree.\n").await;
        b.push(&relay).await;
        let (mut a, mut c) = (Computer::new(&relay).await, Computer::new(&relay).await);
        a.pull().await;
        c.pull().await;
        a.change(File, "One, a.\n\nTwo.\n\nThree.\n").await;
        b.change(File, "One.\n\nTwo and b.\n\nThree.\n").await;
        c.change(File, third).await;
        for _ in 0..4 {
            a.sync(&relay).await;
            b.sync(&relay).await;
            c.sync(&relay).await;
        }
        let files = [a.file(), b.file(), c.file()];
        assert_eq!([&files[0], &files[0]], [&files[1], &files[2]]);
        let joined = "One, a.\n\nTwo and b.\n\nThree, c.\n";
        assert_eq!(files[0] == joined, whole, "{files:?}");
        let asked = [a.asked().await, b.asked().await, c.asked().await];
        assert!(
            asked[1].len() >= asks && asked[2].len() >= asks,
            "{asked:#?}"
        );
        assert!(asks == 1 || asked.iter().all(Vec::is_empty), "{asked:#?}");
    }
}
