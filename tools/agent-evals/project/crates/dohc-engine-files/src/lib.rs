/// Whether dohc keeps a file under this name.
pub fn keeps_name(name: &str) -> bool {
    !name.is_empty() && !name.ends_with(' ')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_trailing_space() {
        assert!(!keeps_name("plan.md "));
    }
}
