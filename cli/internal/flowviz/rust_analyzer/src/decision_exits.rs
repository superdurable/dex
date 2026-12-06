// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Collect the values a Step handler can exit with.

use proc_macro2::{Span, TokenStream, TokenTree};
use serde_json::json;
use syn::visit::{self, Visit};
use syn::{Block, Expr, Stmt, spanned::Spanned};

use crate::expressions::{
    ExpressionCalls, block_tail, expression_path, join_predicates, match_predicate, peel,
    source_text,
};
use crate::handlers::HandlerExpressions;
use crate::{RustFlowGraph, RustFlowSource, located_id};

pub(crate) struct HandlerOutcome<'source> {
    pub(crate) expression: &'source Expr,
    pub(crate) condition: String,
    /// The return, tail, or local use site that yields `expression`.
    pub(crate) location: Span,
}

pub(crate) struct HandlerExits<'source> {
    pub(crate) outcomes: Vec<HandlerOutcome<'source>>,
    /// Trailing panic-like statements, which end the handler without a value.
    pub(crate) diverging_statements: usize,
}

impl RustFlowSource<'_> {
    /// Follows every local, as Wait and resource analysis expect.
    pub(crate) fn handler_outcomes<'expression>(
        &self,
        handler: &HandlerExpressions<'expression>,
    ) -> Vec<HandlerOutcome<'expression>> {
        handler_exits(handler, false).outcomes
    }

    /// Follows only stable locals, so a reassigned decision is never drawn from its initializer.
    pub(crate) fn decision_exits<'expression>(
        &self,
        handler: &HandlerExpressions<'expression>,
    ) -> HandlerExits<'expression> {
        handler_exits(handler, handler.phase != "rpc")
    }
}

fn handler_exits<'expression>(
    handler: &HandlerExpressions<'expression>,
    stable_locals_only: bool,
) -> HandlerExits<'expression> {
    let mut collector = OutcomeCollector {
        calls: &handler.calls,
        stable_locals_only,
        exits: HandlerExits {
            outcomes: Vec::new(),
            diverging_statements: 0,
        },
    };
    for (expression, condition) in handler.calls.conditional_returns() {
        collector.collect(expression, condition, None, 0);
    }
    if block_ends_in_diverging_statement(handler.block) {
        collector.exits.diverging_statements += 1;
    }
    let outcomes = &mut collector.exits.outcomes;
    if outcomes.len() > 1 && outcomes.iter().any(|outcome| !outcome.condition.is_empty()) {
        for outcome in outcomes.iter_mut() {
            if outcome.condition.is_empty() {
                outcome.condition = "otherwise".to_owned();
            }
        }
    }
    collector.exits
}

struct OutcomeCollector<'calls, 'source> {
    calls: &'calls ExpressionCalls<'source>,
    stable_locals_only: bool,
    exits: HandlerExits<'source>,
}

impl<'source> OutcomeCollector<'_, 'source> {
    fn collect(
        &mut self,
        expression: &'source Expr,
        condition: &str,
        use_site: Option<Span>,
        depth: usize,
    ) {
        if depth >= 24 {
            return;
        }
        let location = use_site.unwrap_or_else(|| expression.span());
        let resolved = if self.stable_locals_only {
            self.calls.resolve_stable(expression)
        } else {
            self.calls.resolve(expression)
        };
        let use_site = if std::ptr::eq(resolved, peel(expression)) {
            use_site
        } else {
            Some(location)
        };
        match resolved {
            Expr::Block(block) => {
                if let Some(label) = &block.label {
                    let breaks = BreakValues::collect(&block.block, Some(&label.name.ident), false);
                    self.collect_breaks(resolved, breaks, condition, use_site, depth);
                }
                self.collect_block(&block.block, condition, use_site, depth);
            }
            Expr::If(branch) => {
                let predicate = source_text(&branch.cond);
                self.collect_block(
                    &branch.then_branch,
                    &join_predicates(condition, &predicate),
                    use_site,
                    depth,
                );
                if let Some((_, alternative)) = &branch.else_branch {
                    self.collect(
                        alternative,
                        &join_predicates(condition, &format!("!({predicate})")),
                        use_site,
                        depth + 1,
                    );
                }
            }
            Expr::Match(branch) => {
                for arm in &branch.arms {
                    let predicate = match_predicate(&branch.expr, arm);
                    self.collect(
                        &arm.body,
                        &join_predicates(condition, &predicate),
                        use_site,
                        depth + 1,
                    );
                }
            }
            Expr::Loop(repeat) => {
                let label = repeat.label.as_ref().map(|label| &label.name.ident);
                let breaks = BreakValues::collect(&repeat.body, label, true);
                self.collect_breaks(resolved, breaks, condition, use_site, depth);
            }
            Expr::Call(call) if expression_path(&call.func).as_deref() == Some("Ok") => {
                if let Some(value) = call.args.first() {
                    self.collect(value, condition, use_site, depth + 1);
                }
            }
            Expr::Return(_) => {}
            _ => self.exits.outcomes.push(HandlerOutcome {
                expression: resolved,
                condition: condition.to_owned(),
                location,
            }),
        }
    }

    fn collect_block(
        &mut self,
        block: &'source Block,
        condition: &str,
        use_site: Option<Span>,
        depth: usize,
    ) {
        if let Some(tail) = block_tail(block) {
            let condition = join_predicates(condition, self.calls.tail_predicate(tail));
            self.collect(tail, &condition, use_site, depth + 1);
        } else if block_ends_in_diverging_statement(block) {
            self.exits.diverging_statements += 1;
        }
    }

    /// A break hidden in a macro body cannot be classified, so the whole target is reported.
    fn collect_breaks(
        &mut self,
        target: &'source Expr,
        breaks: BreakValues<'source>,
        condition: &str,
        use_site: Option<Span>,
        depth: usize,
    ) {
        if breaks.hides_break {
            self.exits.outcomes.push(HandlerOutcome {
                expression: target,
                condition: condition.to_owned(),
                location: use_site.unwrap_or_else(|| target.span()),
            });
            return;
        }
        for value in breaks.values {
            self.collect(value, condition, use_site, depth + 1);
        }
    }
}

/// Collects the `break` values that leave one loop or labeled block.
struct BreakValues<'source> {
    label: Option<String>,
    accepts_unlabeled: bool,
    inner_loops: usize,
    values: Vec<&'source Expr>,
    hides_break: bool,
}

impl<'source> BreakValues<'source> {
    fn collect(
        body: &'source Block,
        label: Option<&proc_macro2::Ident>,
        accepts_unlabeled: bool,
    ) -> Self {
        let mut breaks = Self {
            label: label.map(ToString::to_string),
            accepts_unlabeled,
            inner_loops: 0,
            values: Vec::new(),
            hides_break: false,
        };
        breaks.visit_block(body);
        breaks
    }

    fn visit_inner_loop(&mut self, visit_body: impl FnOnce(&mut Self)) {
        self.inner_loops += 1;
        visit_body(self);
        self.inner_loops -= 1;
    }
}

impl<'source> Visit<'source> for BreakValues<'source> {
    fn visit_expr_break(&mut self, exit: &'source syn::ExprBreak) {
        let targets_this = match &exit.label {
            Some(label) => self.label.as_deref() == Some(label.ident.to_string().as_str()),
            None => self.accepts_unlabeled && self.inner_loops == 0,
        };
        if targets_this && let Some(value) = &exit.expr {
            self.values.push(value);
        }
        visit::visit_expr_break(self, exit);
    }

    fn visit_expr_loop(&mut self, repeat: &'source syn::ExprLoop) {
        self.visit_inner_loop(|breaks| visit::visit_expr_loop(breaks, repeat));
    }

    fn visit_expr_while(&mut self, repeat: &'source syn::ExprWhile) {
        self.visit_inner_loop(|breaks| visit::visit_expr_while(breaks, repeat));
    }

    fn visit_expr_for_loop(&mut self, repeat: &'source syn::ExprForLoop) {
        self.visit_inner_loop(|breaks| visit::visit_expr_for_loop(breaks, repeat));
    }

    fn visit_expr_closure(&mut self, _closure: &'source syn::ExprClosure) {}

    fn visit_expr_async(&mut self, _block: &'source syn::ExprAsync) {}

    fn visit_item(&mut self, _item: &'source syn::Item) {}

    fn visit_macro(&mut self, invocation: &'source syn::Macro) {
        self.hides_break |= tokens_contain_break(&invocation.tokens);
    }
}

fn tokens_contain_break(tokens: &TokenStream) -> bool {
    tokens.clone().into_iter().any(|token| match token {
        TokenTree::Ident(identifier) => identifier == "break",
        TokenTree::Group(group) => tokens_contain_break(&group.stream()),
        _ => false,
    })
}

fn block_ends_in_diverging_statement(block: &Block) -> bool {
    match block.stmts.last() {
        Some(Stmt::Macro(statement)) => is_diverging_macro(&statement.mac),
        Some(Stmt::Expr(Expr::Macro(invocation), _)) => is_diverging_macro(&invocation.mac),
        _ => false,
    }
}

fn is_diverging_macro(invocation: &syn::Macro) -> bool {
    invocation.path.segments.last().is_some_and(|segment| {
        matches!(
            segment.ident.to_string().as_str(),
            "panic" | "unreachable" | "todo" | "unimplemented" | "bail"
        )
    })
}

/// An `Err` result or a panic-like macro ends the handler without a decision.
pub(crate) fn is_error_or_diverging(expression: &Expr) -> bool {
    match expression {
        Expr::Call(call) => expression_path(&call.func).as_deref() == Some("Err"),
        Expr::Macro(invocation) => is_diverging_macro(&invocation.mac),
        _ => false,
    }
}

pub(crate) fn returns_only_error(outcomes: &[HandlerOutcome<'_>]) -> bool {
    !outcomes.is_empty() && outcomes.iter().all(|outcome| {
        matches!(outcome.expression, Expr::Call(call) if expression_path(&call.func).as_deref() == Some("Err"))
    })
}

/// Reports one hidden exit, or the whole handler when `outcome` is `None`.
pub(crate) fn add_hidden_decision(
    handler: &HandlerExpressions<'_>,
    outcome: Option<&HandlerOutcome<'_>>,
    graph: &mut RustFlowGraph,
) {
    let location = outcome.map_or_else(|| handler.block.span(), |outcome| outcome.location);
    let unknown = located_id(&format!("unknown:{}", handler.id), location);
    graph.node(
        unknown.clone(),
        "unknown",
        "Dynamic Dex decision",
        location,
        json!({}),
    );
    graph.edge(
        "transition",
        handler.id,
        &unknown,
        "dynamic",
        location,
        json!({}),
    );
    let message = if handler.phase == "timeout" {
        let mut message = "handle_timeout must directly return a Dex decision such as StepDecision::go_to or StepDecision::force_fail".to_owned();
        if outcome.is_some() {
            let returned = location.source_text().unwrap_or_default();
            message.push_str(&format!(
                " ({})",
                returned.split_whitespace().collect::<Vec<_>>().join(" ")
            ));
        }
        message
    } else {
        "execute must directly return a Dex decision such as StepDecision::go_to or StepDecision::graceful_complete".to_owned()
    };
    graph.diagnostic("error", "hidden_dex_decision", message, Some(location));
}
