import pytest

from server import calculate


@pytest.mark.parametrize("expression, value", [
    ("2*(3+4)", 14),  # the board's "done when"
    ("-2 ** 2", -4),
    ("7 // 2 + 7 % 2", 4),
    ("1 / 4", 0.25),
    ("1.5e3 + 0.5", 1500.5),
])
def test_arithmetic(expression, value):
    assert calculate(expression) == value


@pytest.mark.parametrize("expression, why", [
    ("__import__('os').system('id')", "not allowed"),  # what eval() would run
    ("open('/etc/passwd').read()", "not allowed"),
    ("(1).__class__", "not allowed"),
    ("x + 1", "not allowed"),
    ("True + 1", "not allowed"),
    ("9 ** 9 ** 9", "exponent"),  # would hang the server
    ("1" * 201, "longer than"),
    ("1 / 0", "division by zero"),
    ("2 *", "not an expression"),
])
def test_refuses(expression, why):
    with pytest.raises(ValueError, match=why):
        calculate(expression)
