use semver::Version;

fn beta(version: &Version) -> bool {
    version.pre.as_str().strip_prefix("beta.").is_some_and(|n| {
        !n.starts_with('0') && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
    })
}

// Limit both automatic and manual checks to the installed channel, even
// if a release manifest is accidentally published at the wrong endpoint.
pub fn should_offer(installed: &Version, candidate: &Version) -> bool {
    candidate.cmp_precedence(installed).is_gt()
        && ((installed.pre.is_empty() && candidate.pre.is_empty())
            || (beta(installed) && beta(candidate)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(from: &str, to: &str) -> bool {
        should_offer(&from.parse().unwrap(), &to.parse().unwrap())
    }

    #[test]
    fn stable_and_beta_never_cross_channels() {
        assert!(offer("1.7.43", "1.8.0"));
        assert!(!offer("1.7.43", "1.8.0-beta.1"));
        assert!(!offer("1.8.0-beta.1", "1.8.0"));
        assert!(!offer("1.8.0-beta.1", "1.9.0"));
        for other in [
            "1.9.0-alpha.1",
            "1.9.0-beta",
            "1.9.0-beta.0",
            "1.9.0-beta.2.fix",
            "1.9.0-rc.1",
        ] {
            assert!(!offer("1.8.0-beta.1", other));
            assert!(!offer("1.7.43", other));
        }
    }

    #[test]
    fn updates_require_strictly_newer_semver_precedence() {
        assert!(offer("1.8.0-beta.9", "1.8.0-beta.10"));
        assert!(offer("1.8.0-beta.10", "1.9.0-beta.1"));
        assert!(!offer("1.8.0-beta.10", "1.8.0-beta.9"));
        assert!(!offer("1.8.0-beta.1", "1.8.0-beta.1"));
        assert!(!offer("1.8.0", "1.8.0+rebuilt"));
    }
}
